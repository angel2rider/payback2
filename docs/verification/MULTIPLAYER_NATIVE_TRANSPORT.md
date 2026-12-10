# Native multiplayer transport — Phase 0/1 completion record

Date: 2026-12-10. Scope: native macOS transport layer only
(`port/src/shims.c`, `port/src/jni_env.c` gate, loopback test). No external
network contact was made (loopback + numeric + NULL names only), no window
was opened (`PB_HEADLESS=1` throughout), the `:8011` server and the Android
device were not touched, and no Photon server was contacted.

Artifact identity (re-verified this session):

- Engine `web/engine/libpayback2.so` SHA-256
  `400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd`
- Browser artifact `wasm_translator/scene.wasm` SHA-256
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
  (unchanged; verified again after all runs below)

Inputs: `docs/verification/AUDIT_MULTIPLAYER_NETWORKING.md` (N-1..N-6),
guest disassembly (`objdump -d`) of the pinned `.so`.

## Claim

Claim: guest POSIX socket calls no longer fail at the native shim boundary.
`getaddrinfo` resolves for real and returns results in the layout the guest
actually reads; `socket/connect/send/recv/sendto/recvfrom/select/ioctl/
setsockopt/getsockopt/getsockname/getpeername` translate Linux/Bionic
constants, `sockaddr` layout, and `errno` numbering to Darwin at the
boundary. A loopback UDP and TCP echo lifecycle through these shims passes
headlessly.

Scope: macOS arm64 `port/pbnative` shim layer + standalone harness including
`port/src/shims.c`. This does **not** claim a Photon connection, a match, or
any server contact (none exists in-repo; liveness of the embedded app IDs is
unknown). Status for Photon multiplayer itself remains `NOT STARTED`
(audit §7) — this closes the transport-primitives part of Phase 1 only.

## What was wrong beyond the audit's N-1 stub

The audit listed the `getaddrinfo` hard stub (N-1), untranslated
`setsockopt` (N-4 caveat), and the `dlsym` fallthrough for
`send/recv/select/ioctl` (N-2). Reading the guest showed three more reasons
the `dlsym` path would silently misbehave even with DNS fixed:

1. **addrinfo layout.** `PhotonConnect::getAddrInfo` (@0x325f84) reads
   `ai_family` at **+4** and `ai_addr` at **+0x20** of the first result node
   (0x325fd4/0x325fd8), then copies 16 bytes (v4) or 28 bytes (v6) from
   `ai_addr`. Darwin `struct addrinfo` has `ai_addr` at +0x18 — handing it
   back verbatim makes the guest dereference `ai_canonname`. The shim now
   synthesises nodes with `ai_addr@+0x20`, `ai_family@+4` (Linux numbering
   2/10), `ai_next@+48`, and Linux-layout `sockaddr` copies, then frees the
   Darwin list internally. Hints are translated field-by-field
   (family 10→AF_INET6, socktype flag bits stripped, `AI_*` bit mapping).
   The guest passes `service=NULL` and patches the port itself
   (@0x325ffc), which the shim supports.
2. **errno numbering + location.** The guest reads errno via `__errno()`
   (Bionic TCB slot, `pthread_shim.c`) and compares Linux codes in
   `PhotonConnect::sendBuffer` (@0x325d34): EAGAIN=11 (retry),
   EMSGSIZE=90→539, ENETDOWN=100/ENETUNREACH=101→534,
   ECONNRESET=104→540, ENOTCONN=107→540, EINPROGRESS=115 (retry).
   Host calls set Darwin codes (EAGAIN=35, ENETUNREACH=51, ...) in the host
   TLS slot, which the guest never sees. Every transport wrapper now routes
   failures through `net_fail()`, publishing the Linux code to the guest
   slot (`pb_errno_ptr()`), and `SO_ERROR` results are translated too.
3. **ioctl request codes.** `TConnect::checkConnection` (@0x3367d8) polls
   with `select(fd+1, read, write, NULL, {0,0})` then issues
   `ioctl(fd, 0x541b /*FIONREAD*/, &n)`. Darwin's FIONREAD is a different
   request word; the shim maps 0x541b→FIONREAD, 0x5421→FIONBIO,
   0x5451/0x5452→FIOCLEX/FIONCLEX. The guest `fd_set` bit layout
   (`fd/64` word, `fd%64` bit @0x336814) is byte-identical to Darwin's for
   fd<1024, so `select` passes sets through with an `nfds` bound check.

## Stubs completed (`port/src/shims.c`)

| Shim | Location | Notes |
|---|---|---|
| `shim_getaddrinfo` | shims.c:707 | Real host resolver; guest-layout synthesis; `EAI_*` Darwin→Linux map `d2l_eai` (shims.c:672); thread-safe (no static buffers) |
| `shim_freeaddrinfo` | shims.c:769 | Frees only the synthesised shape; NULL-safe |
| `shim_socket` | shims.c:451 | AF_INET6 10→30, SOCK_NONBLOCK + SOCK_CLOEXEC handling, errno sync |
| `shim_connect` | shims.c:501 | Bionic→BSD sockaddr, errno sync |
| `shim_send` / `shim_recv` | shims.c:510 / 516 | Was implicit `dlsym`; now explicit + errno sync |
| `shim_sendto` / `shim_recvfrom` | shims.c:522 / 536 | Address translation both ways |
| `shim_select` | shims.c:620 | `nfds` bound (≤1024), errno sync |
| `shim_ioctl` | shims.c:629 | Linux→Darwin request map (above) |
| `shim_setsockopt` | shims.c:595 | SOL_SOCKET 1→0xffff + SO_* optname table `l2d_sockopt` (shims.c:570) |
| `shim_getsockopt` | shims.c:603 | Mirror + `SO_ERROR` value translation |
| `shim_getsockname` / `shim_getpeername` | shims.c:548 / 558 | Darwin→Linux sockaddr output |
| registration + poison | shims.c:134 (poison), 792-805 (register) | Network names can no longer fall through to raw `dlsym` (audit N-2) or the abort trampoline (N-3) |

Intentionally **not** shimmed, with reasons:

- `close` — guest imports it directly (`nm -D`); fds are host fds, host
  `close` via `dlsym` is correct as-is.
- `htons/ntohs/htonl/ntohl/inet_*` — not imported by the guest at all
  (checked `nm -D` undefined set + `oracle_holes.h`); audited, left to
  `dlsym` (pure functions, no errno). The guest does port byte-order work
  inline (e.g. `strh` of the parsed port into the sockaddr).
- `bind/listen/accept` — the guest is a client only; nothing in its import
  set calls them. The harness peer uses host calls directly.
- `gethostbyname`/`gai_strerror` — not imported by the guest.

`port/src/android_shim.c` was inspected (audit N-6) and needed no change:
it has no network surface and the transport belongs in `shims.c`.

## JNI gates (`port/src/jni_env.c:518`)

`GMS_isSignedIn`, `ANDROID_isOnline`, `ANDROID_isChatAllowed` now have an
explicit branch instead of falling through to the generic 0. Default
behaviour is unchanged (0 = signed-out/offline, honest dead-end; now
intentional and labelled in code). Under **`PB_NET_TEST=1` only**, they
return 1 with a one-time log:
`[jni][PB_NET_TEST] GMS_isSignedIn -> 1 (SYNTHETIC transport-test gate, not a real Google sign-in)`.
This exists solely to let a headless transport/Photon attempt be driven;
it creates no Google identity or token, and presenting it as sign-in would
be false. Verified in a real guest boot (below).

## Evidence

All runs headless, no external network (names: `localhost`, `127.0.0.1`,
`NULL`). Loopback harness = `port/tests/native_net_harness.c`, which
`#include`s `port/src/shims.c` and calls the `shim_*` entry points with
guest-shaped (Linux-layout) arguments against host loopback peers.

| Command | Result |
|---|---|
| `PB_HEADLESS=1 port/tests/verify_native_net.sh` | exit 0 — see below |
| `make -C port clean && make -C port pbnative` | exit 0 (only pre-existing warnings in `pthread_shim.c`/`android_shim.c`/`egl_shim.c`/`opensles_shim.c`) |
| `PB_HEADLESS=1 port/tests/verify_native_save.sh` | exit 0, `NATIVE-SAVE PASS` (all 3 boots) |
| `PB_HEADLESS=1 PB_NATIVE_HOLD=8 port/tests/verify_native_audio.sh` | exit 0, `NATIVE-AUDIO PASS` (device sink, 350 callbacks @42.48/s) |
| `timeout 30 env PB_HEADLESS=1 PB_NET_TEST=1 PB_JNIDBG=1 PB_HOLD=3 ... ./port/pbnative web/engine/libpayback2.so engine` | exit 0; log shows `[jni][PB_NET_TEST] GMS_isSignedIn -> 1 (SYNTHETIC...)` and repeated `GMS_isSignedIn()Z -> 0x1` — gate reaches the guest |
| `git diff --check` | see handoff (run last) |

Harness output (verbatim key lines, ports vary per run):

```
ok: getaddrinfo(localhost) rc=0
ok: guest ai_family@+4 == 2
ok: guest ai_addr@+0x20 non-null
ok: sockaddr family LE16 == 2
ok: localhost -> 127.0.0.1
ok: getaddrinfo(NULL,NULL) -> EAI_NONAME linux -2
ok: getaddrinfo(127.0.0.1,5055) rc=0, service port BE bytes 13 BF
ok: guest setsockopt(SO_REUSEADDR linux) / getsockopt -> nonzero (Darwin flag mask 4)
ok: guest connect/send/recv UDP loopback echo ("ping-udp"/"pong-udp")
ok: guest select(udp readable)
ok: guest recv(empty nonblock): rc=-1 errno=11  (Darwin 35 -> Linux EAGAIN 11)
ok: guest connect/send/recv TCP loopback echo ("ping-tcp"/"pong-tcp")
ok: guest getpeername port=<listener>
ok: guest ioctl(FIONREAD linux 0x541b) -> 8 bytes
ok: guest getsockopt(SO_ERROR linux) -> 0
NATIVE-NET PASS (exit 0, timeout-guarded at 20s in the script)
```

Note on the SO_REUSEADDR read-back: Darwin `getsockopt(SO_REUSEADDR)` on a
UDP socket returns the flag mask (4), not Linux's 1 — confirmed against
Python's socket module on this host. The harness asserts nonzero, which
still proves the Linux optname reached the right Darwin option (a wrong
level/optname fails the call). This is host semantics, not a shim bug;
guest code that tests truthiness is unaffected.

### Limitations of this evidence

- The harness exercises the shim functions directly; it does not drive the
  guest binary into `PhotonConnect::getAddrInfo`/`socket()` (the guest
  still stops at the sign-in gate by default, and no Photon peer exists to
  complete a handshake). The guest-layout offsets, ioctl code, and errno
  codes were taken from disassembly of the exact call sites, and the JNI
  gate flip was separately verified in a real headless guest boot, but a
  guest-driven socket call is **not** yet evidenced.
- `localhost` resolution used the system resolver's local mapping; no
  external DNS was needed or used. Remote-name resolution goes through the
  same host `getaddrinfo` — correct by construction, not exercised here
  (external contact was out of bounds for this task).
- `PB_NET_TEST=1` was verified only to flip the three gates in the guest;
  what the guest does next (anonymous Photon auth?) is Phase-2 work.

## Photon endpoint facts extracted from the binary (static, read-only)

Method: `strings -a`/`strings -a -t x`, `nm -D` (149-ish undefined incl.
`socket/connect/close@LIBC` only for the libc surface; the rest of the
Photon socket calls are PairIP oracle GOT holes, `oracle_holes.h:75-81`),
and `objdump -d` immediates. Full app-id UUIDs are **not** reproduced here
(prefix + length only, per brief).

- **App IDs: 2 UUID-shaped literals, each 36 chars.**
  `b7936cff-…` at file offset 0x66259; `41399564-…` at 0x6a778.
  Consistent with separate LoadBalancing and Chat app IDs (audit §1).
  Validity/region binding/liveness: **unknown, not tested** (no external
  calls permitted).
- **Ports.** UDP default 5055 (immediate `0x13bf` at 0x33baa0, EnetConnect
  port getter; socket factory @0x33bae4). TCP default 4530 (`0x11b2` at
  0x33677c; factory @0x3367b8). `LoadBalancing::Client::connect`
  (@0x305b3c) picks 5055 vs 4530 from the protocol byte at `this+0x270`
  (@0x305d14) and adds 3 in one branch (@0x305d2c, a secure-variant port
  offset — the exact flag semantics were not traced).
- **Address construction.** The same function builds `"<addr>:<port>"`
  (wide `:` literal @0x9ada8) and calls `PhotonPeer::connect(string, NULL)`
  (@0x305d9c); a reconnect path reuses a stored `host:port` string
  (@0x305c5c). `PhotonConnect::startConnection` (@0x3266f8) parses
  `host:port` itself (with `[v6]` bracket handling) and spawns the connect
  thread. **No `*.exitgames.com`/`photoncloud`/region hostname literal
  exists in the binary** (strings grep: only mangled symbol names) — the
  NameServer host and the region string are runtime values passed into
  `Client::connect(auth, region, appId, protocol)`; the game-code call
  site that fills them was not traced in this task.
- **Transports.** EnetConnect: `socket(AF_INET6(10) if the v6 byte is set
  else AF_INET(2), SOCK_DGRAM(2), IPPROTO_UDP(17))` @0x33bae4.
  TConnect: `socket(..., SOCK_STREAM(1), IPPROTO_TCP(6))` @0x3367b8.
  No WebSocket class exists (audit §1) — unchanged conclusion.
- **First packets (symbol-level).** Transport init precedes auth:
  `TPeer::sendInit` / `EnetPeer` init path run after `PhotonPeer::connect`
  establishes the socket; then `LoadBalancing::Peer::opAuthenticate`
  (appId + appVersion + region + `AuthenticationValues`) goes to the
  NameServer, whose reply redirects the client to a Master server, where
  `opAuthenticate` repeats before lobby/room ops
  (`opJoinRandomRoom` = Quick, `opJoinRoom`/`opCreateRoom` = named rooms).
  Chat is a parallel `Chat::Client::connect` with the second app ID.
  Exact Init/auth byte layouts were **not** extracted here — they are
  statically visible only as code, and capturing them needs the
  loopback-capture step below.

## Phase-2 connection checklist (concrete, in order)

Prerequisites: a permitted-network environment and a decision on the
server (Photon Cloud with the embedded app IDs, self-hosted Photon Server,
or clean-room — audit §4/§5). Nothing below was executed in this task.

1. **Identify the runtime NameServer host.** It is not a literal. In a
   permitted environment, run the native port headless with
   `PB_NET_TEST=1`, drive Play → Multiplayer → Quick with scripted input
   (input scripting exists for taps; the menu path itself is not yet
   scripted), and observe the resolver query our `shim_getaddrinfo`
   passes to the host (e.g. `dtruss`/resolver logging) — that reveals the
   hostname and confirms `service=NULL` + guest-side port patching.
2. **Loopback capture before any live server.** Point that hostname at
   127.0.0.1 (`/etc/hosts`, the only redirect available without patching
   the pinned binary — binary patching needs its own provenance record per
   AGENTS.md) and run a UDP listener on 5055 (and TCP on 4530). Capture
   the first datagram/stream: expect the transport Init handshake from
   `EnetPeer`/`TPeer::sendInit`, and verify the guest tolerates a
   malformed/empty reply by entering its error state (not aborting —
   audit N-3 class). This also guest-drives `getAddrInfo`→`socket()`→
   `connect()`→`send()` end-to-end for the first time.
3. **Confirm protocol selection.** Record whether the guest chose UDP
   (5055) or TCP (4530) — i.e. trace the protocol byte at `this+0x270`
   from its construction in the game/UI code. Both transports are now
   shimmed, but a server/relay must listen on the chosen one.
4. **Live auth (only with permission + network).** Against the real
   endpoint: `opAuthenticate` to NameServer with appId #1, app version,
   region (record the value from step 1's call), and
   `AuthenticationValues`. Under `PB_NET_TEST=1` there is no GMS token —
   establish whether the guest/server accept anonymous auth (type 0) or
   require a token/userId; do not fake a Google token. Record the Master
   redirect address from the reply and the second `opAuthenticate`.
5. **Room flow.** Quick: `opJoinRandomRoom`; Public/Private/Shortcode:
   `opJoinRoom`/`opCreateRoom` with the shortcode from the UI. Two native
   instances in one room + one Chat message (second app ID, Chat client)
   is the minimum end-to-end evidence for Phase 2 exit (audit §5).
6. **Regression gates to add then:** extend `verify_native_net.sh` (or a
   sibling) with the step-2 loopback Init capture assertion, and keep the
   save/audio gates green. `PB_NET_TEST` must stay opt-in; the default
   signed-out behaviour is the shipping behaviour until a product
   decision replaces it.

## Remaining blockers for live multiplayer (honest list)

1. **No server.** No Photon Cloud reachability test was (or could be) done
   under this task's constraints; embedded app-id validity is unknown.
   Self-hosted Photon needs a licence/binary not in this repo.
2. **Runtime endpoint unknown.** NameServer hostname and region are not
   literals (see above); step 1 of the checklist is required before any
   live attempt, and `/etc/hosts` redirection is the only no-patch lever.
3. **Guest gate default.** `GMS_isSignedIn=0` by default stops the UI at
   sign-in; `PB_NET_TEST=1` flips it synthetically (labelled, not a real
   sign-in). Whether anonymous Photon auth is accepted by guest + server
   is unverified.
4. **Protocol byte untraced** (UDP vs TCP choice, and the +3 secure-port
   branch flag at @0x305d2c).
5. **Guest-driven socket evidence missing.** Transport is proven at the
   shim boundary on loopback, not yet from inside the guest (blocked by
   items 1–3, in that order).
6. **Web target unchanged.** Browser still has no socket layer (audit W-1,
   Phase 3) and would need the relay design; out of scope here.
7. **Apex `httpGet`** (challenges/cloud) still has no handler (audit W-5);
   unrelated to Photon transport but part of the same menu area.
8. **`scene.wasm` untouched** — verified SHA-256 `6543e22b…` after all runs.

## Regression gate

- `PB_HEADLESS=1 port/tests/verify_native_net.sh` — must exit 0; covers
  getaddrinfo layout + EAI mapping, UDP/TCP loopback lifecycle, select,
  ioctl(FIONREAD), sockopt translation, Linux errno publication.
- `PB_HEADLESS=1 port/tests/verify_native_save.sh` and
  `PB_HEADLESS=1 PB_NATIVE_HOLD=8 port/tests/verify_native_audio.sh` —
  unchanged gates, both PASS this session.
- Roadmap wording must keep Photon multiplayer at `NOT STARTED` until
  Phase-2 evidence exists (this record changes no roadmap status; it is
  not edited here).