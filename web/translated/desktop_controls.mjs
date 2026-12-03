// Desktop input translation for the statically translated scene.
// Emits touch-like pointer payloads through the shared input bridge; no guest
// memory writes and no synthetic camera/physics/score state.

export const SURFACE = Object.freeze({ width: 1920, height: 1080 });

// Browser PointerEvent.pointerId is a signed 32-bit long. Virtual ids sit above
// the whole 32-bit range so they never collide with real input pointers.
export const VIRTUAL_IDS = Object.freeze({
  move: 2 ** 32,
  aim: 2 ** 32 + 1,
  fire: 2 ** 32 + 2,
});

export const TOUCH = Object.freeze({
  move: {
    center: [194, 862],
    KeyW: [194, 655],
    KeyA: [5, 862],
    KeyS: [194, 1067],
    KeyD: [383, 862],
  },
  aim: { anchor: [1734, 678] },
  fire: { point: [1702, 862] },
});

const ARROWS = Object.freeze({ ArrowUp: 'KeyW', ArrowLeft: 'KeyA', ArrowDown: 'KeyS', ArrowRight: 'KeyD' });
const KEYS = ['KeyW', 'KeyA', 'KeyS', 'KeyD', ...Object.keys(ARROWS)];
const cx = TOUCH.move.center[0], cy = TOUCH.move.center[1];
const AXIS_X = Math.abs(TOUCH.move.KeyD[0] - cx);
const AXIS_Y = Math.abs(TOUCH.move.KeyW[1] - cy);
const boundX = v => Math.max(0, Math.min(SURFACE.width - 1, v));
const boundY = v => Math.max(0, Math.min(SURFACE.height - 1, v));
const clampX = v => Math.round(boundX(v));
const clampY = v => Math.round(boundY(v));

// Exported so tests and the gamepad layer share the measured D-pad radii.
export const MOVE_RADII = Object.freeze({ x: AXIS_X, y: AXIS_Y });

function event(type, id, x, y, timeStamp, extra = {}) {
  return {
    type, action: type.toUpperCase(), pointerId: id, pointerType: 'touch',
    isPrimary: true, x: clampX(x), y: clampY(y),
    pressure: type === 'up' || type === 'cancel' ? 0 : 1,
    timeStamp, ...extra,
  };
}

// One stick: a single key uses its exact endpoint, opposing keys cancel to the
// centre, and a diagonal is the unit-sum scaled by the measured x/y radii.
function moveTarget(held) {
  const directions = [...new Set(held.map(code => ARROWS[code] ?? code))];
  if (!directions.length) return null;
  if (directions.length === 1) return TOUCH.move[directions[0]];
  let sx = 0, sy = 0;
  for (const key of directions) {
    const p = TOUCH.move[key];
    const dx = p[0] - cx, dy = p[1] - cy;
    const len = Math.hypot(dx, dy) || 1;
    sx += dx / len;
    sy += dy / len;
  }
  const sum = Math.hypot(sx, sy);
  if (sum < 1e-6) return [cx, cy];
  return [cx + (sx / sum) * AXIS_X, cy + (sy / sum) * AXIS_Y];
}

// Analog stick -> the same D-pad geometry the keys use. The caller owns the
// deadzone; here the vector length is clamped to 1 so a full diagonal lands
// exactly where the equivalent key pair lands. +y is forward (screen up).
// Returns null for a centred stick, which callers treat as "released".
export function stickTarget(x, y) {
  let sx = Number.isFinite(x) ? x : 0;
  let sy = Number.isFinite(y) ? y : 0;
  const len = Math.hypot(sx, sy);
  if (len > 1) { sx /= len; sy /= len; }
  if (Math.abs(sx) < 1e-6 && Math.abs(sy) < 1e-6) return null;
  return [cx + sx * AXIS_X, cy - sy * AXIS_Y];
}

function create(dispatch) {
  let enabled = false;
  let fireArmed = false;
  let held = [];
  let moveDown = false;
  let movePoint = null;
  let moveFramePending = false;
  // Analog left stick in [-1, 1]. A deflected stick owns the single movement
  // contact, so key events compose with it instead of fighting it.
  let stickX = 0, stickY = 0;
  let stickActive = false;
  let aimActive = false;
  let aimPoint = null;
  let aimDesired = null;
  let aimStage = null; // 'initial' | 'up' | 'down' | null
  let aimContactDown = false;
  let aimAxisEngaged = false; // the axis (right stick) opened the aim contact
  let fireActive = false;
  const fireOwners = new Set(); // 'pointer' (mouse) | 'gamepad' (digital trigger)

  const emit = events => {
    if (dispatch) for (const e of events) dispatch(e);
    return events;
  };

  // Precedence is explicit: a deflected stick wins over the keys; a centred
  // stick hands the contact back to whatever keys are still held.
  function moveSource() {
    if (stickActive) return stickTarget(stickX, stickY);
    return moveTarget(held);
  }

  function resetAim() {
    aimActive = false;
    aimPoint = aimDesired = aimStage = null;
    aimContactDown = false;
    aimAxisEngaged = false;
  }

  function releaseAll(timeStamp = 0, reason = 'release') {
    const events = [];
    if (moveDown && movePoint) events.push(event('cancel', VIRTUAL_IDS.move, ...movePoint, timeStamp, { reason }));
    if (aimContactDown && aimPoint) events.push(event('cancel', VIRTUAL_IDS.aim, ...aimPoint, timeStamp, { reason }));
    if (fireActive) events.push(event('cancel', VIRTUAL_IDS.fire, ...TOUCH.fire.point, timeStamp, { reason }));
    held = [];
    moveDown = false; movePoint = null; moveFramePending = false;
    stickX = 0; stickY = 0; stickActive = false;
    resetAim();
    fireActive = false; fireArmed = false; fireOwners.clear();
    return emit(events);
  }

  function updateMoveTarget(timeStamp) {
    const target = moveSource();
    if (!target || moveFramePending) return [];
    const e = movePoint && movePoint[0] === clampX(target[0]) &&
              movePoint[1] === clampY(target[1])
      ? [] : [event('move', VIRTUAL_IDS.move, ...target, timeStamp)];
    if (e.length) movePoint = [e[0].x, e[0].y];
    return e;
  }

  // Lift the single movement contact where it currently sits. Shared by the
  // last keyup, a key release while the stick is centred, and a stick that
  // returns to centre with no keys held.
  function endMove(timeStamp, reason) {
    const events = moveDown && movePoint
      ? [event('up', VIRTUAL_IDS.move, ...movePoint, timeStamp, reason ? { reason } : {})]
      : [];
    moveDown = false; movePoint = null; moveFramePending = false;
    return events;
  }

  // Fire is edge-triggered with explicit owners so the mouse button and the
  // pad trigger can overlap without one releasing the other's contact.
  function syncFire(timeStamp) {
    const want = fireArmed && fireOwners.size > 0;
    if (want === fireActive) return emit([]);
    fireActive = want;
    return emit([event(want ? 'down' : 'up', VIRTUAL_IDS.fire, ...TOUCH.fire.point, timeStamp)]);
  }

  // Reset staging is one action per guest present: MOVE to edge, then UP, then
  // DOWN at the anchor, then resume. aimDesired keeps fractional/unconsumed
  // motion and is never truncated by this sequence.
  function flushAimStage(timeStamp = 0) {
    const events = [];
    if (!aimActive || !aimPoint || !aimDesired) return events;
    if (aimStage === 'initial') {
      aimStage = null;
    } else if (aimStage === 'up') {
      events.push(event('up', VIRTUAL_IDS.aim, ...aimPoint, timeStamp));
      aimContactDown = false;
      const [x, y] = TOUCH.aim.anchor;
      aimDesired = [x + (aimDesired[0] - aimPoint[0]), y + (aimDesired[1] - aimPoint[1])];
      aimStage = 'down';
      return events;
    } else if (aimStage === 'down') {
      events.push(event('down', VIRTUAL_IDS.aim, ...TOUCH.aim.anchor, timeStamp));
      aimContactDown = true;
      aimPoint = [...TOUCH.aim.anchor];
      aimStage = 'initial'; // hold the DOWN frame before any further MOVE
      return events;
    }
    const boundXDesired = boundX(aimDesired[0]), boundYDesired = boundY(aimDesired[1]);
    const tx = Math.round(boundXDesired), ty = Math.round(boundYDesired);
    if (boundXDesired !== aimDesired[0] || boundYDesired !== aimDesired[1]) {
      if (aimPoint[0] !== tx || aimPoint[1] !== ty) {
        events.push(event('move', VIRTUAL_IDS.aim, tx, ty, timeStamp));
        aimPoint = [tx, ty];
      }
      aimStage = 'up'; // edge MOVE already emitted; UP waits its own present
      return events;
    }
    if (aimPoint[0] !== tx || aimPoint[1] !== ty) {
      events.push(event('move', VIRTUAL_IDS.aim, tx, ty, timeStamp));
      aimPoint = [tx, ty];
    }
    return events;
  }

  function onPresent(timeStamp = 0) {
    const events = [];
    if (moveFramePending) {
      moveFramePending = false;
      events.push(...updateMoveTarget(timeStamp));
    }
    if (aimActive) events.push(...flushAimStage(timeStamp));
    return emit(events);
  }

  return {
    onPresent,
    get active() { return enabled; },
    get state() {
      return { enabled, fireArmed, held: held.slice(), moveDown, movePoint,
               moveFramePending, stickX, stickY, stickActive, aimActive, aimPoint,
               aimDesired, aimStage, aimContactDown, aimAxisEngaged, fireActive,
               fireOwners: [...fireOwners] };
    },
    isKey(code) { return KEYS.includes(code); },
    enable() { enabled = true; },
    armFire() { if (enabled) fireArmed = true; },
    disable(timeStamp = 0, reason = 'disabled') { enabled = false; return releaseAll(timeStamp, reason); },

    keyDown(code, timeStamp = 0) {
      if (!enabled || !KEYS.includes(code) || held.includes(code)) return emit([]);
      const events = [];
      if (!moveDown) {
        events.push(event('down', VIRTUAL_IDS.move, ...TOUCH.move.center, timeStamp));
        moveDown = true;
        movePoint = [TOUCH.move.center[0], TOUCH.move.center[1]];
        moveFramePending = true; // first far MOVE waits for the anchor's eligible frame
      }
      held.push(code);
      // While the stick is deflected the keys are remembered but the contact
      // stays under the stick; they take over when it returns to centre.
      if (stickActive) return emit(events);
      events.push(...updateMoveTarget(timeStamp));
      return emit(events);
    },
    keyUp(code, timeStamp = 0) {
      if (!held.includes(code)) return emit([]);
      held = held.filter(k => k !== code);
      if (stickActive) return emit([]); // never snap the contact to centre
      if (!held.length) return emit(endMove(timeStamp));
      return emit(updateMoveTarget(timeStamp));
    },

    // ---- analog axes -----------------------------------------------------
    // x,y in [-1, 1]; +x is right and +y is forward. Length is clamped to 1
    // and the contact reuses the measured D-pad radii so keys and stick land
    // on the same coordinates. (0, 0) is exactly a full key release.
    setStick(x, y, timeStamp = 0) {
      if (!enabled) return emit([]);
      const target = stickTarget(x, y);
      if (!target) {
        stickActive = false; stickX = 0; stickY = 0;
        if (held.length) return emit(updateMoveTarget(timeStamp));
        return emit(endMove(timeStamp));
      }
      const events = [];
      stickX = Number.isFinite(x) ? x : 0;
      stickY = Number.isFinite(y) ? y : 0;
      stickActive = true;
      if (!moveDown) {
        events.push(event('down', VIRTUAL_IDS.move, ...TOUCH.move.center, timeStamp));
        moveDown = true;
        movePoint = [TOUCH.move.center[0], TOUCH.move.center[1]];
        moveFramePending = true; // same anchor-first frame as a key press
      }
      events.push(...updateMoveTarget(timeStamp));
      return emit(events);
    },

    // Relative aim motion for a pad stick, fed through the same accumulator and
    // per-present staging as the mouse. A non-zero delta opens the aim contact
    // itself, so a pad-only player needs no separate aim button.
    aimAxis(dx, dy, timeStamp = 0) {
      if (!enabled) return emit([]);
      const sx = Number.isFinite(dx) ? dx : 0;
      const sy = Number.isFinite(dy) ? dy : 0;
      if (!sx && !sy) return emit([]);
      const events = [];
      if (!aimActive) {
        aimActive = aimContactDown = true;
        aimAxisEngaged = true;
        aimPoint = [...TOUCH.aim.anchor];
        aimDesired = [...aimPoint];
        aimStage = 'initial';
        events.push(event('down', VIRTUAL_IDS.aim, ...aimPoint, timeStamp));
      }
      aimDesired = [aimDesired[0] + sx, aimDesired[1] + sy];
      if (!aimStage) events.push(...flushAimStage(timeStamp));
      return emit(events);
    },
    // Ends only the contact the axis opened; a mouse-held aim survives.
    aimAxisEnd(timeStamp = 0) {
      if (!aimAxisEngaged) return emit([]);
      const events = aimContactDown ? [event('up', VIRTUAL_IDS.aim, ...aimPoint, timeStamp)] : [];
      resetAim();
      return emit(events);
    },

    // Digital trigger. Shares ownership with the mouse button.
    setFire(down, timeStamp = 0) {
      if (!enabled) return emit([]);
      if (down) fireOwners.add('gamepad'); else fireOwners.delete('gamepad');
      return syncFire(timeStamp);
    },

    aimDown(timeStamp = 0) {
      if (!enabled || aimActive) return [];
      aimActive = aimContactDown = true;
      aimPoint = [...TOUCH.aim.anchor];
      aimDesired = [...aimPoint];
      aimStage = 'initial';
      return emit([event('down', VIRTUAL_IDS.aim, ...aimPoint, timeStamp)]);
    },
    aim(dx, dy, timeStamp = 0) {
      const sx = Number.isFinite(dx) ? dx : 0;
      const sy = Number.isFinite(dy) ? dy : 0;
      if (!aimActive || (!sx && !sy)) return [];
      aimDesired = [aimDesired[0] + sx, aimDesired[1] + sy];
      return aimStage ? [] : emit(flushAimStage(timeStamp));
    },
    aimUp(timeStamp = 0) {
      const events = aimContactDown ? [event('up', VIRTUAL_IDS.aim, ...aimPoint, timeStamp)] : [];
      resetAim();
      return emit(events);
    },
    fireDown(timeStamp = 0) {
      if (!enabled) return emit([]);
      fireOwners.add('pointer');
      return syncFire(timeStamp);
    },
    fireUp(timeStamp = 0) {
      fireOwners.delete('pointer');
      return syncFire(timeStamp);
    },
    releaseKeys(timeStamp = 0, reason = 'modifier') {
      if (!held.length) return emit([]);
      held = [];
      if (stickActive) return emit([]); // the stick still owns the contact
      return emit(endMove(timeStamp, reason));
    },
    releaseAll,
  };
}

export function createDesktopControls(options = {}) {
  return create(options && typeof options.dispatch === 'function' ? options.dispatch : undefined);
}

export function createDesktopDispatch({ runtime, canInject, isStopped, log } = {}) {
  return (payload) => {
    if (!runtime || typeof runtime.dispatchPointer !== "function") return false;
    if (isStopped && isStopped()) return false;
    if (runtime.stats && runtime.stats.disposed) return false;
    const release = payload.type === "up" || payload.type === "cancel";
    if (!release && !(canInject && canInject())) return false;
    try {
      runtime.dispatchPointer(payload);
      return true;
    } catch (err) {
      if (log) log(`desktop dispatchPointer error: ${err && err.message ? err.message : err}`);
      return false;
    }
  };
}

export function createEscapeGate() {
  let owned = false;
  return {
    get owned() { return owned; },
    keydown(captureOrPending) { owned = !captureOrPending; return owned; },
    keyup() { const forward = owned; owned = false; return forward; },
    clear() { owned = false; },
  };
}

// Auto-repeat keydown for Escape must never create an ordinary BACK press after
// capture has ended.
export function ignoreRepeatedEscape(e) {
  return !!e && e.code === 'Escape' && e.type === 'keydown' && !!e.repeat;
}

export function isModifiedKeyEvent(e) {
  return !!(e && (e.metaKey || e.ctrlKey || e.altKey));
}
