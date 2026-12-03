// Gamepad -> desktop control model.
//
// This layer only *samples* the Gamepad API and drives the analog axis API on
// desktop_controls.mjs (setStick/aimAxis/setFire). It never touches guest
// memory and never invents camera/physics state: every effect leaves through
// the same dispatch(payload) bridge as mouse + WASD.
//
// Design constraints honoured here:
//   - no pad connected  -> total no-op (no events, no allocations per frame);
//   - isActive() false  -> no new events (the pointer-lock gate); whatever we
//     had applied is released once so nothing sticks down;
//   - the Gamepad API is polled inside requestAnimationFrame and every read is
//     defensive, so a missing/blocked navigator.getGamepads is inert;
//   - aim deltas are scaled by frame time, so sensitivity does not depend on
//     the refresh rate.

// Standard-mapping indices (W3C "standard" layout).
export const PAD = Object.freeze({
  MAPPING: 'standard',
  DEADZONE: 0.15,
  // Aim travel in screen pixels per millisecond at full right-stick deflection
  // (1.2 px/ms => ~20 px per 16.7 ms frame at the edge, ~1200 px/s).
  AIM_SENSITIVITY: 1.2,
  MAX_FRAME_MS: 64, // clamp a stalled tab so one frame cannot fling the aim
  AXIS: Object.freeze({ leftX: 0, leftY: 1, rightX: 2, rightY: 3 }),
  BUTTON: Object.freeze({
    A: 0, B: 1, X: 2, Y: 3, LB: 4, RB: 5, LT: 6, RT: 7,
    BACK: 8, START: 9, LS: 10, RS: 11,
    DUP: 12, DDOWN: 13, DLEFT: 14, DRIGHT: 15,
  }),
  // Any of these fires. RT is analog on most pads, A/Cross is always digital.
  FIRE_BUTTONS: Object.freeze([7, 0]),
  FIRE_THRESHOLD: 0.5,
  START_BUTTONS: Object.freeze([9]),
  // B/Circle would be a handbrake; the touch model has no separate brake
  // contact, so it stays deliberately unbound rather than guessing.
  UNBOUND_BUTTONS: Object.freeze([1]),
});

const finite = (v, fallback = 0) => (Number.isFinite(v) ? v : fallback);

// Radial deadzone with rescaling: the direction is preserved and the remaining
// travel is stretched back to [0, 1] so the stick still reaches the D-pad edge.
export function applyDeadzone(x, y, dz = PAD.DEADZONE) {
  const sx = finite(x), sy = finite(y);
  const mag = Math.hypot(sx, sy);
  if (mag <= dz) return [0, 0];
  const scaled = Math.min(1, (mag - dz) / (1 - dz));
  return [(sx / mag) * scaled, (sy / mag) * scaled];
}

export function axisValue(pad, index) {
  const axes = pad && pad.axes;
  return axes && Number.isFinite(Number(axes[index])) ? Number(axes[index]) : 0;
}

// Modern pads report {pressed, value}; a few report plain booleans.
export function buttonValue(pad, index) {
  const buttons = pad && pad.buttons;
  if (!buttons) return 0;
  const b = buttons[index];
  if (typeof b === 'number') return Math.max(0, Math.min(1, b));
  if (b && typeof b === 'object') {
    if (Number.isFinite(Number(b.value))) return Math.max(0, Math.min(1, Number(b.value)));
    return b.pressed ? 1 : 0;
  }
  return b ? 1 : 0;
}

export function isPressed(pad, index, threshold = PAD.FIRE_THRESHOLD) {
  return buttonValue(pad, index) >= threshold;
}

// Left stick + D-pad -> one vector in desktop convention (+x right, +y forward).
export function leftVector(pad) {
  const [sx, sy] = applyDeadzone(axisValue(pad, PAD.AXIS.leftX),
                                 axisValue(pad, PAD.AXIS.leftY));
  let x = sx;
  let y = -sy; // gamepad axis 1 is -1 when pushed up; screen/desktop +y is up
  x += (isPressed(pad, PAD.BUTTON.DRIGHT) ? 1 : 0) - (isPressed(pad, PAD.BUTTON.DLEFT) ? 1 : 0);
  y += (isPressed(pad, PAD.BUTTON.DUP) ? 1 : 0) - (isPressed(pad, PAD.BUTTON.DDOWN) ? 1 : 0);
  const len = Math.hypot(x, y);
  if (len > 1) { x /= len; y /= len; }
  return [x, y];
}

// Right stick -> relative aim delta in screen pixels for one frame. The signs
// match the mouse route exactly: aimDesired lives in screen space (y grows
// downward), and a stick pushed up reports axis 1 = -1, so it must produce a
// negative dy -- the same delta as mousemove with a negative movementY.
export function aimDelta(pad, dtMs, sensitivity = PAD.AIM_SENSITIVITY) {
  const [ax, ay] = applyDeadzone(axisValue(pad, PAD.AXIS.rightX),
                                 axisValue(pad, PAD.AXIS.rightY));
  const dt = Math.max(0, Math.min(PAD.MAX_FRAME_MS, finite(dtMs)));
  return [ax * sensitivity * dt, ay * sensitivity * dt];
}

function pressedButtons(pad) {
  const out = [];
  const buttons = pad && pad.buttons;
  if (!buttons) return out;
  for (let i = 0; i < buttons.length; i++) {
    if (buttonValue(pad, i) > 0) out.push({ index: i, value: Math.round(buttonValue(pad, i) * 1000) / 1000 });
  }
  return out;
}

function padAxes(pad) {
  const axes = pad && pad.axes;
  if (!axes) return [];
  return Array.from(axes, v => Math.round(finite(Number(v)) * 1000) / 1000);
}

export function createGamepadControls(options = {}) {
  const opts = options || {};
  const controls = opts.controls || null;
  const requestActivation = typeof opts.requestActivation === 'function' ? opts.requestActivation : null;
  const gate = typeof opts.isActive === 'function' ? opts.isActive : () => true;
  const log = typeof opts.log === 'function' ? opts.log : () => {};

  const navigatorRef = typeof globalThis.navigator !== 'undefined' ? globalThis.navigator : null;
  const getGamepads = typeof opts.getGamepads === 'function' ? opts.getGamepads
    : (navigatorRef && typeof navigatorRef.getGamepads === 'function'
        ? () => navigatorRef.getGamepads() : null);
  const clock = typeof opts.now === 'function' ? opts.now
    : (typeof globalThis.performance !== 'undefined' && typeof globalThis.performance.now === 'function'
        ? () => globalThis.performance.now() : () => Date.now());
  const requestFrame = typeof opts.requestFrame === 'function' ? opts.requestFrame
    : (typeof globalThis.requestAnimationFrame === 'function'
        ? cb => globalThis.requestAnimationFrame(cb) : null);
  const cancelFrame = typeof opts.cancelFrame === 'function' ? opts.cancelFrame
    : (typeof globalThis.cancelAnimationFrame === 'function'
        ? h => globalThis.cancelAnimationFrame(h) : null);
  const win = opts.window || (typeof globalThis.window !== 'undefined' ? globalThis.window : null);
  const doc = opts.document || (typeof globalThis.document !== 'undefined' ? globalThis.document : null);

  let running = false;
  let handle = null;
  let lastTime = null;
  let pads = [];
  let pad = null;
  let startHeld = false;
  let aimEngaged = false;
  let releases = 0;
  let activations = 0;
  let lastError = null;
  let applied = { stick: [0, 0], aim: [0, 0], fire: false };

  const call = (fn, ...args) => {
    if (!controls || typeof controls[fn] !== 'function') return undefined;
    try { return controls[fn](...args); }
    catch (err) { lastError = `${fn}: ${err && err.message ? err.message : err}`; log(`gamepad ${lastError}`); return undefined; }
  };

  function readPads() {
    if (!getGamepads) { pads = []; return pads; }
    try {
      const list = getGamepads();
      pads = list ? Array.from(list).filter(p => p && p.connected !== false) : [];
    } catch (err) {
      lastError = `getGamepads: ${err && err.message ? err.message : err}`;
      pads = [];
    }
    return pads;
  }

  function pickPad(list = pads) {
    // Prefer the standard mapping, otherwise the first connected pad.
    return list.find(p => p.mapping === PAD.MAPPING) || list[0] || null;
  }

  function ownsAnything() {
    return applied.stick[0] !== 0 || applied.stick[1] !== 0 ||
           aimEngaged || applied.fire;
  }

  // Release every contact this layer opened. Called on stop, blur, hidden and
  // when the pointer-lock gate closes, so nothing can stick down.
  function release(reason = 'release') {
    if (!ownsAnything()) { lastTime = null; return false; }
    const now = finite(clock());
    if (applied.stick[0] !== 0 || applied.stick[1] !== 0) call('setStick', 0, 0, now);
    if (aimEngaged) call('aimAxisEnd', now);
    if (applied.fire) call('setFire', false, now);
    applied = { stick: [0, 0], aim: [0, 0], fire: false };
    aimEngaged = false;
    lastTime = null;
    releases++;
    log(`gamepad released (${reason})`);
    return true;
  }

  function pollStart(p) {
    const down = PAD.START_BUTTONS.some(i => isPressed(p, i));
    if (!down) { startHeld = false; return; }
    if (startHeld) return;
    startHeld = true;
    if (gate()) return;
    // Start/Menu asks the page for mouse+WASD capture; the page decides.
    if (!requestActivation) return;
    activations++;
    try { requestActivation(); }
    catch (err) { lastError = `requestActivation: ${err && err.message ? err.message : err}`; log(lastError); }
  }

  // One poll. Exposed so tests (and diagnostics) can drive it without rAF; it
  // is inert until start() and after stop() so a stopped layer can never
  // reopen a contact.
  function tick(nowMs) {
    if (!running) return status();
    readPads();
    pad = pickPad();
    if (!pad) { release('no-pad'); return status(); }
    pollStart(pad);
    if (!gate()) { release('inactive'); return status(); }

    const t = finite(nowMs, finite(clock()));
    const dt = lastTime === null ? 0 : Math.max(0, Math.min(PAD.MAX_FRAME_MS, t - lastTime));
    lastTime = t;

    const stick = leftVector(pad);
    const stickMoved = Math.abs(stick[0] - applied.stick[0]) > 1e-4 ||
                       Math.abs(stick[1] - applied.stick[1]) > 1e-4;
    if (stickMoved) {
      applied.stick = stick;
      call('setStick', stick[0], stick[1], t);
    }

    const [adx, ady] = aimDelta(pad, dt);
    if (adx || ady) {
      aimEngaged = true;
      applied.aim = [adx, ady];
      call('aimAxis', adx, ady, t);
    } else if (aimEngaged) {
      aimEngaged = false;
      applied.aim = [0, 0];
      call('aimAxisEnd', t);
    }

    const fire = PAD.FIRE_BUTTONS.some(i => isPressed(pad, i));
    if (fire !== applied.fire) {
      applied.fire = fire;
      call('setFire', fire, t);
    }
    return status();
  }

  function frame() {
    handle = null;
    if (!running) return;
    try { tick(finite(clock())); }
    catch (err) {
      lastError = `tick: ${err && err.message ? err.message : err}`;
      log(`gamepad ${lastError}`);
    }
    if (running && requestFrame) handle = requestFrame(frame);
  }

  function onConnected(e) {
    const p = e && e.gamepad;
    log(`gamepad connected: ${p && p.id ? p.id : 'unknown'}`);
  }
  function onDisconnected(e) {
    const p = e && e.gamepad;
    log(`gamepad disconnected: ${p && p.id ? p.id : 'unknown'}`);
    release('disconnected');
  }
  function onBlur() { release('blur'); }
  function onVisibility() {
    if (doc && doc.hidden) release('hidden');
  }

  function listen(on) {
    const method = on ? 'addEventListener' : 'removeEventListener';
    if (win && typeof win[method] === 'function') {
      win[method]('gamepadconnected', onConnected);
      win[method]('gamepaddisconnected', onDisconnected);
      win[method]('blur', onBlur);
    }
    if (doc && typeof doc[method] === 'function') {
      doc[method]('visibilitychange', onVisibility);
    }
  }

  function status() {
    readPads();
    const p = pickPad();
    return {
      running,
      supported: !!getGamepads,
      mapping: PAD.MAPPING,
      connected: pads.length,
      active: !!gate(),
      releases,
      activations,
      error: lastError,
      pad: p ? {
        index: finite(p.index), id: String(p.id ?? ''), mapping: String(p.mapping ?? ''),
        axes: padAxes(p), buttons: pressedButtons(p),
      } : null,
      stick: applied.stick.map(v => Math.round(v * 1000) / 1000),
      aim: applied.aim.map(v => Math.round(v * 1000) / 1000),
      fire: applied.fire,
    };
  }

  function start() {
    if (!running) {
      running = true;
      lastTime = null;
      listen(true);
      if (!getGamepads) {
        lastError = 'Gamepad API unavailable';
        log('gamepad: Gamepad API unavailable; gamepad controls inert');
      }
      if (getGamepads && requestFrame) handle = requestFrame(frame);
    }
    return status();
  }

  function stop() {
    if (handle !== null && cancelFrame) {
      try { cancelFrame(handle); } catch (_) { /* ignored */ }
    }
    handle = null;
    const wasRunning = running;
    running = false;
    if (wasRunning) {
      release('stop');
      listen(false);
    }
    startHeld = false;
    return status();
  }

  return {
    start, stop, tick,
    get status() { return status(); },
    get running() { return running; },
  };
}
