# W1.4 match entry under throttling — 2026-12-07

## Claim

Entering a match while the tab is throttled does not stall presentation:
- **Hidden/background tab:** PASS. Match entry completes while
  `document.hidden === true` and presents continue (~50/s), because guest
  threads are driven by MessageChannel macrotasks rather than rAF. Only the
  rAF-driven audio pump pauses (recorded as a W1.3/M3.5 lifecycle issue).
- **Frozen tab:** PASS. A 3 s `frozen` state injected mid-entry recovers on
  `active`; presents 217 -> 527, match marker 31.
- **CPU-throttled slow device:** the level-load stall reproduces (2.50 s at 1x,
  10.7 s at 4x) but is guest decode compute, not port-owned.

## Scope and artifact identity

- Headless Chrome 158, Metal-ANGLE WebGL2, Apple Silicon macOS.
- Scene `6543e22b…3189f` (pinned), engine `400228b6…b7fd`.
- Throttling: `Emulation.setCPUThrottlingRate`, `Page.setWebLifecycleState`,
  and a second page + `bringToFront` for hidden-tab visibility.

## Evidence

| Run | Result |
|---|---|
| hidden tab, enter match | entered while hidden; presents ~50/s; 2.70 s longest gap (same as visible) |
| frozen 3 s mid-entry | recovered; marker 31; presents 217 -> 527 |
| CPU 4x | 10.65-10.75 s present gap; match entered; linear in throttle (4.28x for 4x) |
| CPU profile | 42.0 % in `f_3009b0` (VP8L Huffman helper), 7.1 % `f_f67c8`, 4.0 % `f_266f78`; JS overhead ~10 % |

During the gap the in-page sampler keeps ticking and asset I/O is complete
(17,873,318 B / 3,091 calls), so the main thread is responsive; the guest is
busy decoding already-loaded level assets. Audio drive on/off changes the gap by
~0.1 s.

## Limitations

- CPU throttling is a slow-device proxy, not real Android hardware (R4.2).
- Headless Chrome detaches the frame near 27-30 s, so steady-state fps under
  4x was not observed.
- One run per configuration.

## Regression gate

Headless probe under 4x throttle entering a match: (a) sampler gap never
> ~500 ms, (b) presents resume after marker 0x3a7000 > 10, (c) no runtime
errors or error-state threads; plus a hidden-tab probe asserting presents
advance while `document.hidden`.
