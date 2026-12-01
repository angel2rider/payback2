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

function create(dispatch) {
  let enabled = false;
  let fireArmed = false;
  let held = [];
  let moveDown = false;
  let movePoint = null;
  let moveFramePending = false;
  let aimActive = false;
  let aimPoint = null;
  let aimDesired = null;
  let aimStage = null; // 'initial' | 'up' | 'down' | null
  let aimContactDown = false;
  let fireActive = false;

  const emit = events => {
    if (dispatch) for (const e of events) dispatch(e);
    return events;
  };

  function resetAim() {
    aimActive = false;
    aimPoint = aimDesired = aimStage = null;
    aimContactDown = false;
  }

  function releaseAll(timeStamp = 0, reason = 'release') {
    const events = [];
    if (moveDown && movePoint) events.push(event('cancel', VIRTUAL_IDS.move, ...movePoint, timeStamp, { reason }));
    if (aimContactDown && aimPoint) events.push(event('cancel', VIRTUAL_IDS.aim, ...aimPoint, timeStamp, { reason }));
    if (fireActive) events.push(event('cancel', VIRTUAL_IDS.fire, ...TOUCH.fire.point, timeStamp, { reason }));
    held = [];
    moveDown = false; movePoint = null; moveFramePending = false;
    resetAim();
    fireActive = false; fireArmed = false;
    return emit(events);
  }

  function updateMoveTarget(timeStamp) {
    const target = moveTarget(held);
    if (!target || moveFramePending) return [];
    const e = movePoint && movePoint[0] === clampX(target[0]) &&
              movePoint[1] === clampY(target[1])
      ? [] : [event('move', VIRTUAL_IDS.move, ...target, timeStamp)];
    if (e.length) movePoint = [e[0].x, e[0].y];
    return e;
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
               moveFramePending, aimActive, aimPoint, aimDesired, aimStage, aimContactDown, fireActive };
    },
    isKey(code) { return KEYS.includes(code); },
    enable() { enabled = true; },
    armFire() { if (enabled) fireArmed = true; },
    disable(timeStamp = 0, reason = 'disabled') { enabled = false; return releaseAll(timeStamp, reason); },

    keyDown(code, timeStamp = 0) {
      if (!enabled || !KEYS.includes(code) || held.includes(code)) return emit([]);
      const events = [];
      if (!held.length) {
        events.push(event('down', VIRTUAL_IDS.move, ...TOUCH.move.center, timeStamp));
        moveDown = true;
        movePoint = [TOUCH.move.center[0], TOUCH.move.center[1]];
        moveFramePending = true; // first far MOVE waits for the anchor's eligible frame
      }
      held.push(code);
      events.push(...updateMoveTarget(timeStamp));
      return emit(events);
    },
    keyUp(code, timeStamp = 0) {
      if (!held.includes(code)) return emit([]);
      held = held.filter(k => k !== code);
      if (!held.length) {
        const p = movePoint || TOUCH.move.center;
        const events = moveDown ? [event('up', VIRTUAL_IDS.move, ...p, timeStamp)] : [];
        moveDown = false; movePoint = null; moveFramePending = false;
        return emit(events);
      }
      return emit(updateMoveTarget(timeStamp));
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
      if (!enabled || !fireArmed || fireActive) return emit([]);
      fireActive = true;
      return emit([event('down', VIRTUAL_IDS.fire, ...TOUCH.fire.point, timeStamp)]);
    },
    fireUp(timeStamp = 0) {
      if (!fireActive) return emit([]);
      fireActive = false;
      return emit([event('up', VIRTUAL_IDS.fire, ...TOUCH.fire.point, timeStamp)]);
    },
    releaseKeys(timeStamp = 0, reason = 'modifier') {
      if (!held.length) return emit([]);
      const events = moveDown && movePoint
        ? [event('up', VIRTUAL_IDS.move, ...movePoint, timeStamp, { reason })] : [];
      held = [];
      moveDown = false; movePoint = null; moveFramePending = false;
      return emit(events);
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
