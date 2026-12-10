# 06 — INPUT + CAMERA: clean-room behavioral spec

Date: 2026-12-10. Static analysis only; no window, browser, or device was launched for this note. This is a clean-room behavioral specification derived from the evidence files listed in section 1. It describes required behavior and measured facts; it does not reproduce source code.

## 1. Evidence base and limits

Primary evidence read for this note:

- docs/reference/WEB_INPUT_ABI.md — scoped static recovery of the guest GameActivity input ABI in the patched engine library (SHA-256 400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd), including the event pump consumer behavior, double-buffer ownership, and the isolated marshaling bridge contract.
- docs/verification/WASD_INPUT_FIX.md — measured before/after record for WASD/arrow steering in the translated browser scene (headless Chrome, synthetic keyboard events, bridge counters as oracle).
- web/input_bridge.js — the host marshaling bridge that encodes pointer and key records into guest-shaped buffers.
- web/translated/run_v2.mjs input sections (DOM pointer/key forwarding, pointer-lock capture, desktop dispatch seam, gamepad wiring), plus the two modules it imports for this subsystem: web/translated/desktop_controls.mjs and web/translated/gamepad_controls.mjs.
- docs/reference/FEATURE_INVENTORY.md, Controls and Camera rows — guest Options menu tables naming the sensitivity/invert/camera settings.

Limits that apply to everything below:

- The guest pump evidence comes from static disassembly of one patched binary. It proves what that binary reads, not what any other build or SDK version does (WEB_INPUT_ABI.md section 1).
- The WASD evidence proves DOM-to-bridge-to-guest-buffer delivery with synthetic events. It does not prove physical key feel, real pointer-lock exit gestures, OS key-repeat timing, or frame-by-frame car motion (WASD_INPUT_FIX.md, Limitations).
- Camera behavior is evidenced only at the settings-table level (section 7). No camera-mode enumeration, range, or default is proven by the sources read; unknowns are stated rather than filled in.

## 2. The guest input contract (what the engine actually reads)

The engine consumes input through a GameActivity-style double buffer, not through per-key gameplay handlers:

- Pointer (motion) records are the gameplay channel. The pump reads, per event: the action word (low byte = action, bits 8-15 = pointer index), the selected pointer id, and its X/Y floats; MOVE iterates all pointers in the record (WEB_INPUT_ABI.md section 5). Actions DOWN (0) and POINTER_DOWN (5) share the press path; UP (1) and POINTER_UP (6) share release; MOVE (2) updates tracked contacts. Only X/Y among the 48 per-pointer axes are read by this pump; other axes may be carried but are ignored by the examined consumer.
- CANCEL (3) is single-contact in this guest: it cancels only the selected pointer id, matching one tracked slot at a time. A host must therefore emit one single-pointer CANCEL record per cancelled contact; one multi-pointer CANCEL would leave the other contacts held (WEB_INPUT_ABI.md section 5). This is a hard requirement, not a detail.
- Key records are almost entirely ignored by the examined pump. The only key test is Android BACK (keycode 4) on key-up (action 1), which invokes the guest back/menu routine. Every other keycode/action combination is ignored in that pump (WEB_INPUT_ABI.md section 5). Consequence: sending canonical Android keycodes for WASD/arrows/Enter does not drive the car. Keyboard steering only works by translating keys into virtual touch contacts on the on-screen D-pad (sections 3 and 5).
- Buffering: two fixed-capacity buffers (16 motion / 4 key records by default) are swapped when non-empty; a buffer must not be overwritten until the guest has cleared both counts. Counts are published last. Host pending queues are bounded (defaults 256 motion / 128 key), coalesce consecutive MOVEs and key autorepeats, and reserve space so a release cannot be crowded out by move/repeat traffic (WEB_INPUT_ABI.md section 7; web/input_bridge.js).
- Records carry monotonic nanosecond event and down times; a timestamp earlier than the last accepted time is clamped forward. History arrays are optional in the recovered ABI and the bridge emits none (historySize 0, null history pointers), which is safe because the pump reads only current pointer state (WEB_INPUT_ABI.md sections 3, 7).
- Default native filters (recovered): motion is accepted only from the touchscreen source id; the key filter rejects numeric codes 24, 25, 27, 164, 168, 169 (WEB_INPUT_ABI.md section 4). A clean-room host should preserve touchscreen-source tagging for pointer records so the same acceptance rule holds.

## 3. Touch model: D-pad and buttons as virtual contacts

The guest has no abstract control API; everything is touch contacts at surface-pixel coordinates on a 1920x1080 reference surface. The desktop and gamepad layers therefore synthesize the same contacts a finger would produce. Measured geometry from the translated scene (web/translated/desktop_controls.mjs, TOUCH table):

- Movement stick (left D-pad): contact anchors at center (194, 862). Direction endpoints: forward/up (194, 655), left (5, 862), back/down (194, 1067), right (383, 862). Radii: 189 px horizontally, 207 px vertically. These endpoints are the measured stick positions; a clean implementation must land contacts on them (within backing-scale rescaling, section 5.3) or steering misses the stick.
- Aim contact: anchor point (1734, 678) on the right side. Relative aim motion moves this contact; see section 5.2 for staging rules.
- Fire contact: fixed point (1702, 862), edge-triggered down/up only.
- Virtual contact ids sit above the 32-bit range (2^32, 2^32+1, 2^32+2 for move/aim/fire) so synthesized contacts can never collide with real browser pointer ids. Real contacts are remapped stably to guest ids 0..7; a ninth simultaneous contact is rejected (WEB_INPUT_ABI.md section 7).

Stick composition rules (behavioral requirements):

- One movement contact at a time. A first directional press emits DOWN at the stick center, then the contact moves to the direction endpoint; the first far MOVE waits for the next presented frame so the anchor DOWN is visible to the guest first (moveFramePending staging in desktop_controls.mjs).
- Opposing directions cancel to center. Diagonals are the unit-sum of the held direction vectors, scaled by the measured x/y radii, so a diagonal lands where the equivalent key pair lands.
- Releasing the last held direction lifts the contact (UP at its current point). Releasing one of several held directions moves the contact to the remaining combination instead of lifting it.
- An analog stick (gamepad) and held keys share the single movement contact: a deflected stick owns it, keys held meanwhile are remembered and take over when the stick returns to center; a centered stick with no keys held is a full release. Stick length is clamped to 1 and mapped through the same radii (desktop_controls.mjs stickTarget/setStick).
- Bounds: all synthesized coordinates clamp to the surface (0..width-1, 0..height-1) after rounding.

Real touch/mouse/pen pointers (menu path, run_v2.mjs forwardPointer):

- Only a pointer that went down on the canvas may move; hovering never steers. Moves are surface pixels: CSS offset scaled by backing-size/CSS-size.
- Pointer capture is taken on down; up/cancel are also listened for on the window so a release outside the canvas still lands, with duplicate delivery suppressed. Lost pointer capture cancels contacts rather than leaving a stuck down.
- Mouse downs with a non-left button do not start menu contacts.
- While pointer-lock capture is active (section 5.2), real pointer events belong to the desktop layer and are never forwarded to the menu/touch path; entering capture cancels pre-existing menu contacts.

## 4. Android keycode and BACK semantics

Key encoding (web/input_bridge.js):

- DOM KeyboardEvent.code values map to Android keycodes: Escape and BrowserBack both map to 4 (BACK); arrows map to 19-22; letters are contiguous from 29 (A) so W is 51; digits from 7; Space is 62; Enter 66; modifiers, navigation, function, and numpad codes follow the canonical Android numbering table in the bridge. Unknown codes are rejected (return false, no state change); an explicit numeric Android keycode may bypass the DOM lookup.
- Key records encode action DOWN (0) or UP (1) from the host explicit isDown flag — the down/up wrapper name must not be trusted to set the action (a recovered native-side bug; WEB_INPUT_ABI.md section 6). Each key tracks its own original down time and repeat count; autorepeat increments repeatCount and coalesces in the pending queue.

BACK behavior in the translated page (run_v2.mjs forwardKey):

- Outside capture, Escape is an ordinary key: its keydown arms an ownership gate and its keyup is forwarded as Android BACK, which the guest pump acts on at key-up (back/menu). An unpaired Escape keyup (browser consumed the down, or capture ended first) is swallowed.
- During pointer-lock capture, Escape keydown exits capture via the single cleanup path and is prevent-defaulted; it is not forwarded as BACK. Autorepeated Escape keydowns are ignored entirely so key repeat after capture ends can never manufacture a BACK press (ignoreRepeatedEscape in desktop_controls.mjs).
- Modified keys (Ctrl/Meta/Alt) are never captured as steering: any held movement keys are released and the key is forwarded normally.
- Space is prevent-defaulted while the scene is presenting (stops page scroll and focused-button activation); text-input targets keep their keys untouched.

Requirement summary: a clean-room host must implement BACK-on-release as the only guest-visible keyboard semantic, must keep the capture-exit Escape from leaking into BACK, and must not require raw keycodes for gameplay (see section 5.1).

## 5. Keyboard, mouse, and gamepad mapping

### 5.1 The WASD-steer / pointer-lock-aim split (core requirement)

Verified root cause and fix (WASD_INPUT_FIX.md): keyboard listeners were always window-level, so focus was never the blocker. The blocker was gating — WASD/arrows were translated to the D-pad contact only while pointer lock was held, and were otherwise forwarded as raw Android keys (W maps to keycode 51), which the driving path ignores because it reads touch D-pad contact.

Required split in the translated scene:

- Steering (WASD + arrows) works whenever the scene is presenting: not stopped/disposed, event unmodified, target not a text input. Focus element (body, button, canvas) is irrelevant. Unmodified keydown enables desktop controls on demand; repeats are ignored (contact stays down until keyup/blur cleanup); the steer path prevent-defaults. WASD and arrow keys are aliases through one direction table (Up=W, Left=A, Down=S, Right=D).
- Mouse aim/fire works only under pointer lock: captureActive requires desktop controls enabled, capture requested, pointer lock on the canvas, document focus, and a live runtime. Entering capture explicitly blurs the toolbar button and focuses the canvas so Enter/Space cannot toggle capture under the game.
- The dispatch seam enforces the split: move (steer) contacts are allowed without lock; aim/fire contacts require captureActive; up/cancel releases always pass, so lock loss can never strand a held contact.
- Cleanup on blur, hidden tab, pointer-lock loss, Escape, button toggle, fault, or context loss releases all contacts through the one path (releases emitted before the gate closes). After Esc exits lock, WASD steering still works — by design, per the measured record.
- Measured after-fix behavior (WASD_INPUT_FIX.md): KeyW from body focus, after Enable click, after Esc, and after canvas click all deliver the virtual move contact at (194, 655) and clear on keyup; ArrowRight lands at (383, 862); blur while held clears the contact; re-press steers again. Virtual move id observed live: 4294967296 (2^32).

### 5.2 Pointer-lock aim and fire

- mousemove under capture feeds relative deltas (movementX/Y) into an aim accumulator anchored at (1734, 678). The accumulator keeps fractional, unconsumed motion; it is never truncated by surface bounds — demand beyond an edge is carried, not discarded.
- Aim staging is one step per guest present: when the desired point hits a surface edge, the sequence is MOVE to edge (one frame), UP (next frame), DOWN at the anchor (next frame), then resume from the anchor with the carried delta re-applied. The initial DOWN is held for one present before any MOVE. This exists because the guest reads contacts per presented frame; a same-frame edge sequence would be invisible.
- Right mouse button (button 2) press opens the aim contact at the anchor (aimDown); release closes it (aimUp). Left button (button 0) is fire: edge-triggered down/up at the fire point, and it is armed only from the first animation frame after lock is confirmed. Context menu is suppressed under capture. Fire has explicit owners (mouse pointer vs gamepad trigger): the contact is down while any owner holds it, up when the last owner releases, so overlapping input devices cannot release each other fire.
- Exit paths: pointerlockerror / pointerlockchange-to-unlocked run the same cleanup as blur (section 5.1). A lock request that resolves after a cleanup or a newer request is discarded (generation counter).

### 5.3 Coordinate scaling at the dispatch seam

Desktop/gamepad contacts are authored in 1920x1080 reference pixels, but the guest bridge is sized to the actual canvas backing store. At any other backing size (Retina-class, reduced render scale, governor scale), points are rescaled by backing/1920 and backing/1080 at the single dispatch seam, covering WASD and gamepad contacts alike (run_v2.mjs desktopDispatch). Without this, contacts land on wrong guest pixels and steering misses the stick. Real pointer events scale by the same backing/CSS ratio at capture time. A clean-room implementation must scale at exactly one seam per path and must use the backing size in effect for that frame bridge.

### 5.4 Gamepad

Standard-mapping pads only are preferred (first connected pad otherwise); no pad means total no-op. Polling runs inside requestAnimationFrame; every read is defensive (missing/blocked Gamepad API is inert).

- Left stick (axes 0/1) plus D-pad buttons (12-15) compose one movement vector (+x right, +y forward; gamepad axis 1 up is -1, so it is inverted to screen-up convention). Radial deadzone 0.15 with rescaling: direction preserved, remaining travel stretched back to full deflection so the stick still reaches the D-pad edge.
- Right stick (axes 2/3) produces relative aim deltas through the same accumulator/staging as the mouse. A non-zero right-stick delta opens the aim contact itself (no separate aim button needed); centering ends only the contact the axis opened, leaving a mouse-held aim intact. Aim speed: 1.2 px/ms at full deflection (about 20 px per 16.7 ms frame), scaled by frame time so sensitivity is refresh-rate independent; frame delta is clamped to 64 ms so a stalled tab cannot fling the aim.
- Fire: right trigger (button 7, analog threshold 0.5) or A/Cross (button 0). Start/Menu (button 9) requests the same pointer-lock capture as the toolbar button (edge-triggered) — there is one capture path. B/Circle (button 1) is deliberately unbound: the touch model has no separate brake contact, and the implementation refuses to guess one.
- Gating asymmetry (important): although the dispatch seam would allow the steer contact without lock, the gamepad layer itself is gated by captureActive — with no lock it emits nothing and releases anything it had applied. A pad therefore cannot steer menus, and pad steering in practice requires the lock that Start requests. Keyboard steering is the only no-lock gameplay path. Stop, blur, hidden, disconnect, and gate-close all release pad-owned contacts exactly once.

## 6. Sensitivity, linearity, invert, and calibrate settings

Guest-evidenced settings (FEATURE_INVENTORY.md, Options > Controls): two parallel table sets exist in the binary (0x386458/0x3864e8/0x386578 and the duplicate 0x3865d8/0x386668/0x3866f8) naming: Sensitivity (phrase 1520), Linearity (1521), Control Method (2855), Aiming Style (2512), Invert X (2515), Invert Y (2516), Driving (3013), Aiming (2517), and Calibrate (1522-1524). The duplication is likely per input scheme; which set a given host presents is not proven statically.

What is not proven by the sources read: value ranges, units, defaults, step sizes, persistence offsets, or the exact effect of each field on guest math. A clean-room implementation must therefore:

- Present these fields as guest-owned settings (they persist with the guest settings save), not as host-side constants.
- Not hardcode guest sensitivity/invert behavior into the host bridge; the host layer in the translated scene does not apply Sensitivity, Linearity, or Invert at all — mouse aim deltas enter the accumulator 1:1 in screen pixels (y down), and stick mapping uses fixed radii. Any invert/sensitivity shaping evidenced by the guest must happen guest-side; host-side equivalents (gamepad deadzone/aim-rate in section 5.4) are port conveniences, clearly separate from guest fields.
- Treat Control Method / Aiming Style / Driving / Aiming / Calibrate as enumerated-or-action rows whose guest-side semantics remain unknown until menu-interaction evidence exists (section 11).

## 7. Camera: evidenced behavior and unknowns

Evidenced (FEATURE_INVENTORY.md, Options > Camera): the guest Camera options page has two parallel tables (0x386170 and 0x3867d0) with exactly three settings: On foot (phrase 1593), In vehicle (1592), and Height (1464). The Options hub lists Camera (1591) beside Controls and Graphics. Help contains a Controls body with headings for Move & Attack, Vehicles, Driving, Tanks, and Helicopters (FEATURE_INVENTORY.md, Help row), which is the only textual hint that camera/control framing differs by vehicle class.

Not evidenced by the sources read, and therefore not specified here:

- The meaning of the On foot / In vehicle rows: whether they select camera modes (distances/angles presets), toggle behaviors, or cycle named views — unknown. Row kind, value lists, ranges, and defaults are not given in the inventory.
- Height: range, unit, and whether it is a shared offset or per-context value — unknown.
- Any in-game camera switch input (button/key/touch region), follow lag, collision behavior, or first/third-person modes — no evidence in the files read. The host desktop layer explicitly synthesizes no camera state (desktop_controls.mjs header: no synthetic camera/physics/score); all camera motion observable in the port is guest-produced in response to aim/move contacts and guest settings.
- Whether the two Camera tables are per-input-scheme duplicates (as suspected for Controls) or something else — unproven.

Clean-room requirement: implement camera as guest-owned behavior driven by (a) the three guest settings above and (b) aim/move contacts; the host must not invent camera modes, smoothing, or collision rules. Any future claim about camera modes needs dynamic menu-interaction or disassembly evidence (section 11).

## 8. Latency expectations

No end-to-end latency number is measured in the sources read. The following are structural expectations a clean-room implementation must meet, derived from the recovered buffering/staging design:

- Queue-then-publish: host events are queued and published to the guest only at buffer swap (next guest pump). Input therefore has a floor of up to one guest frame of queueing delay, plus host dispatch time. Events must never be written into a buffer the guest still holds.
- Same-frame tap visibility: translated guests can miss a DOWN+UP pair that lands in one batch because their UI accumulator sees only the final pointer state. The bridge option splitContactTransitions splits contact transitions across distinct frame buffers (DOWN in one batch, UP in a later one), preserving order. A clean-room host for such guests must guarantee a pressed frame for taps, at the cost of up to one extra frame on release visibility.
- Aim reset staging costs frames: an edge hit consumes one present per stage (MOVE, UP, DOWN, resume), so worst-case aim continuity breaks span roughly 3 presents. Fractional demand is preserved across the reset, so no aim distance is lost, only delayed.
- First-move anchoring: the first far MOVE of a fresh movement contact waits one present after the center DOWN (section 3). Directional taps shorter than a frame still produce DOWN-then-MOVE-then-UP across frames; hosts must not collapse them.
- Gamepad: one poll per animation frame; aim integrates frame time (clamped 64 ms), so a stalled tab delays rather than jumps aim. Stick changes below 1e-4 are suppressed as no-ops.
- Key handling: autorepeat is coalesced and does not re-trigger steering; keyup/blur are the release authorities. Queue bounds guarantee releases are never dropped behind move/repeat floods (section 2).
- Clock: monotonic nanosecond event times; backward timestamps clamp to the last accepted time. Browser/worker clock epochs must be aligned by the integrator — unit correctness is proven, epoch alignment is the host responsibility (WEB_INPUT_ABI.md section 7).
- Verification bar used in the measured record: about 900 ms synthetic key holds with bridge counters as oracle (motion +2 per press/release cycle, live contact at the measured endpoint, cleared on keyup/blur). That proves delivery, not feel or frame latency; a clean-room acceptance test should assert the same counter-level contract and separately measure frame counts for tap visibility if latency claims are made. Physical-device feel, real lock-exit gestures, and OS repeat timing remain unmeasured (WASD_INPUT_FIX.md, Limitations).

## 9. Clean-room input requirements (consolidated)

1. Guest contract: touchscreen-sourced pointer records carrying X/Y per pointer; DOWN/POINTER_DOWN press, UP/POINTER_UP release, MOVE update; one single-pointer CANCEL record per cancelled contact; key records where only BACK (4) on UP has guest effect. Double-buffered, publish-counts-last, never overwrite a held buffer; bounded host queues with release reservation and MOVE/repeat coalescing.
2. Coordinates are surface (backing-store) pixels, clamped to bounds; authored desktop points scale from the 1920x1080 reference by backing/reference at one seam; real pointers scale by backing/CSS. NaN/Infinity coordinates are rejected without state change.
3. Contact model: max 8 real contacts with stable guest ids 0..7; synthetic move/aim/fire contacts use ids above 2^32 and the measured geometry in section 3 (stick center/endpoints/radii, aim anchor, fire point). Hover never activates. Single movement contact with stick-over-keys precedence, opposing-cancel, diagonal unit-sum.
4. Split gating: WASD/arrows steer via the virtual stick whenever the scene is presenting (window-level keys, any focus, repeats ignored, text inputs and Ctrl/Meta/Alt combos excluded); mouse aim/fire and gamepad output require pointer-lock capture; releases always pass. One cleanup path for blur/hidden/lock-loss/Escape/button/fault/context-loss emits releases before closing the gate.
5. Aim: relative deltas accumulate fractionally at the anchor; edge hits stage MOVE/UP/DOWN across presents without losing demand; fire is owner-tracked and edge-triggered; right button = aim hold, left = fire, context menu suppressed under capture; fire arms after lock confirmation.
6. Keys: canonical Android keycodes with BACK synthesized on Escape/BrowserBack key-up outside capture; capture-exit Escape and its autorepeats never reach BACK; Space prevent-defaulted while presenting; modifiers release held steering and forward normally.
7. Gamepad: standard mapping preferred; radial deadzone 0.15 rescaled; left stick + D-pad compose the move vector; right stick aims through the mouse accumulator at 1.2 px/ms frame-time-scaled (64 ms clamp); RT/A fire (threshold 0.5); Start requests capture; B/Circle unbound; no pad or no capture means no output and exactly-once release.
8. Settings: Sensitivity, Linearity, Control Method, Aiming Style, Invert X/Y, Driving, Aiming, Calibrate and Camera (On foot, In vehicle, Height) are guest-owned fields. The host applies no guest sensitivity/invert shaping and invents no camera behavior.
9. Failure safety: invalid payloads return false with accepted-contact state unchanged; blur/hidden/lost-capture/context-loss cancel every contact (keys get UP via cancel-all); a rejected ninth contact is refused explicitly, never truncated into an invalid action index.

## 10. Complexity assessment

- Marshaling/buffering layer: moderate. Fixed layouts, double buffering, coalescing, and release reservation are well-specified by recovered ABI facts; the traps are ownership (never overwrite held buffer), the single-contact CANCEL fanout, and explicit key action encoding.
- Contact synthesis (D-pad/aim/fire geometry, staging, owner-tracked fire, edge-reset aim): moderate-high. The per-present staging and split-transition rules exist because the guest samples contacts per frame; getting same-frame tap invisibility wrong produces intermittent, hard-to-see failures.
- Gating/lifecycle (pointer lock, Escape ownership, blur/hidden/context cleanup, gamepad gate asymmetry, single-seam scaling): moderate, but regression-prone — the WASD defect was exactly a gating error that unit-level key forwarding could not see.
- Settings/camera semantics: low implementation complexity (guest-owned), high uncertainty (section 11). Do not spend host complexity here until guest behavior is evidenced.

## 11. Unknowns and open questions

1. Camera rows: the value domain and effect of On foot, In vehicle, and Height; which of the two parallel tables a host presents; whether any in-game input switches camera framing (none evidenced in sources read).
2. Controls rows: ranges/units/defaults for Sensitivity and Linearity; enumerated values for Control Method, Aiming Style, Driving, Aiming; what Calibrate adjusts (three phrases, 1522-1524); which duplicate table set applies per host/input scheme.
3. Guest-side effect of Invert X/Y and Aiming Style on the aim contact (the host passes deltas through 1:1; shaping, if any, is guest-side).
4. Touch UI beyond the measured contacts: whether additional on-screen buttons (jump, weapon swap, map, pause touch targets) exist beyond move/aim/fire points, and their exact regions. The sources read prove only the three synthesized contacts and generic real-pointer menu forwarding.
5. Vehicle-class control differences hinted by Help headings (Driving, Tanks, Helicopters): whether the same stick contacts mean different things per vehicle, and any camera framing change per class.
6. Multi-pointer guest semantics beyond X/Y (pressure/size/orientation are carried but unread by the examined pump); historical motion sampling (recovered layout, bridge emits none); any second consumer outside the examined pump (text input, controller-specific paths).
7. Latency: no measured end-to-end or per-frame latency; clock-epoch alignment between browser and guest clocks; coordinate rotation/density behavior under resized presentation beyond backing scaling.
8. Real-input validation: physical keyboard/pointer-lock gestures, real gamepads, and touch feel are unmeasured; current evidence is synthetic events plus bridge counters (and, for the ABI, isolated marshaling tests — 17/17 pass reported in WEB_INPUT_ABI.md section 8).

## 12. Evidence index

- Guest pump, record layouts, CANCEL trap, BACK-only key test, filters, double-buffer ownership: WEB_INPUT_ABI.md sections 2-5.
- Bridge contract (scaling, ids, queues, coalescing, timestamps): WEB_INPUT_ABI.md section 7 and web/input_bridge.js.
- WASD root cause, fix, before/after measurements, limitations: WASD_INPUT_FIX.md (Claim, Root cause, Before, Fix, After, Limitations).
- DOM forwarding, capture gating, Escape gate, dispatch-seam scaling, cleanup paths, gamepad wiring: web/translated/run_v2.mjs (input wiring from captureActive through the gamepad section).
- Stick geometry, composition, aim staging, fire owners, Escape/modifier helpers: web/translated/desktop_controls.mjs.
- Gamepad mapping, deadzone, aim rate, gating, release rules: web/translated/gamepad_controls.mjs.
- Controls/Camera settings names and table addresses: FEATURE_INVENTORY.md rows Options (hub), Options > Controls, Options > Camera, Help.
