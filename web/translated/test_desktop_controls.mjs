import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDesktopControls, createDesktopDispatch, createEscapeGate,
  VIRTUAL_IDS, TOUCH, SURFACE, MOVE_RADII, stickTarget,
  ignoreRepeatedEscape, isModifiedKeyEvent,
} from './desktop_controls.mjs';
import {
  PAD, applyDeadzone, axisValue, buttonValue, isPressed, leftVector,
  aimDelta, createGamepadControls,
} from './gamepad_controls.mjs';

function armed(dispatch) {
  const c = createDesktopControls({ dispatch });
  c.enable(); c.armFire();
  return c;
}
const sig = e => [e.action, e.pointerId, e.x, e.y].join(':');

test('proven coordinate constants are used', () => {
  assert.deepEqual(TOUCH.move.center, [194, 862]);
  assert.deepEqual(TOUCH.move.KeyW, [194, 655]);
  assert.deepEqual(TOUCH.move.KeyS, [194, 1067]);
  assert.deepEqual(TOUCH.move.KeyA, [5, 862]);
  assert.deepEqual(TOUCH.move.KeyD, [383, 862]);
  assert.deepEqual(TOUCH.aim.anchor, [1734, 678]);
  assert.deepEqual(TOUCH.fire.point, [1702, 862]);
  assert.ok(VIRTUAL_IDS.move > 2 ** 31);
  assert.equal(new Set(Object.values(VIRTUAL_IDS)).size, 3);
});

test('D-pad DOWN at centre is seen before the first MOVE (present gate)', () => {
  const c = armed();
  const first = c.keyDown('KeyW', 1);
  assert.deepEqual(first.map(sig), [`DOWN:${VIRTUAL_IDS.move}:194:862`]);
  assert.deepEqual(c.onPresent(2).map(sig), [`MOVE:${VIRTUAL_IDS.move}:194:655`]);
  assert.deepEqual(c.keyUp('KeyW', 3).map(sig), [`UP:${VIRTUAL_IDS.move}:194:655`]);
});

test('opposing keys cancel to centre; diagonal is normalized on both axes', () => {
  const c = armed();
  c.keyDown('KeyW', 1); c.onPresent(2);
  const cancelEvents = c.keyDown('KeyS', 3);
  assert.deepEqual(cancelEvents.map(e => [e.x, e.y]), [[194, 862]], 'direction change flushes immediately');
  const before = c.onPresent(5);
  assert.deepEqual(before, [], 'no duplicate move once settled');

  const d = armed();
  d.keyDown('KeyW', 1); d.onPresent(2);
  const diagEvents = d.keyDown('KeyD', 3);
  const diag = diagEvents.find(e => e.type === 'move');
  assert.equal(!!diag, true, 'direction change emits a move event');
  assert.equal(diag.x > 194, true);
  assert.equal(diag.y < 862, true);
  assert.ok(Math.abs(diag.x - 325) <= 6, `x ${diag.x}`);
  assert.ok(Math.abs(diag.y - 715) <= 6, `y ${diag.y}`);
});

test('key transitions never stick and last keyup releases', () => {
  const c = armed();
  c.keyDown('KeyW', 1); c.onPresent(2);
  c.keyDown('KeyD', 3);
  assert.deepEqual(c.state.held, ['KeyW', 'KeyD']);
  c.keyUp('KeyD', 4);
  assert.deepEqual(c.state.held, ['KeyW']);
  c.keyUp('KeyW', 5);
  assert.equal(c.state.moveDown, false);
  assert.deepEqual(c.keyUp('KeyW', 6), []);
});

test('aim DOWN at anchor is seen before first MOVE, then cumulative deltas', () => {
  const c = armed();
  assert.deepEqual(c.aim(40, 0, 0), [], 'hover does not start aiming');
  const first = c.aimDown(1);
  assert.deepEqual(first.map(sig), [`DOWN:${VIRTUAL_IDS.aim}:1734:678`]);
  assert.deepEqual(c.aim(40, 0, 1), []);
  assert.deepEqual(c.aim(-10, 5, 2), [], 'pending first move waits for present');
  const moved = c.onPresent(3);
  assert.deepEqual(moved.map(sig), [`MOVE:${VIRTUAL_IDS.aim}:1764:683`]);
  const next = c.aim(-4, 1, 4);
  assert.deepEqual(next.map(sig), [`MOVE:${VIRTUAL_IDS.aim}:1760:684`]);
});

test('aim reset is staged per present and preserves remainder', () => {
  const c = armed();
  c.aimDown();
  c.aim(100, 0, 1); c.onPresent(2); // visible point at x=1834
  const e1 = c.aim(200, 0, 3); // desired x=2034, beyond the right edge
  assert.deepEqual(e1.map(e => e.action), ['MOVE'], 'edge move first');
  assert.deepEqual([e1[0].x, e1[0].y], [SURFACE.width - 1, 678]);
  assert.equal(c.state.aimStage, 'up');

  const e2 = c.onPresent(4);
  assert.deepEqual(e2.map(e => e.action), ['UP'], 'UP waits its own present');
  assert.equal(c.state.aimStage, 'down');

  const e3 = c.onPresent(5);
  assert.deepEqual(e3.map(e => e.action), ['DOWN'], 'DOWN waits its own present');
  assert.deepEqual([e3[0].x, e3[0].y], [1734, 678]);
  assert.equal(c.state.aimStage, 'initial');
  assert.ok(Math.abs(c.state.aimDesired[0] - 1849) < 1e-6, 'remainder preserved');

  assert.deepEqual(c.aim(10, 0, 7), [], 'new movement during the DOWN frame is held');
  const e4 = c.onPresent(8);
  assert.deepEqual(e4.map(e => e.action), ['MOVE'], 'resume remainder plus held movement');
  assert.ok(e4[0].x > 1734 && e4[0].x <= SURFACE.width - 1);
});

test('huge delta integrated MOVE travel equals injected delta across all resets', () => {
  const c = armed();
  const total = 5000;
  let anchor = TOUCH.aim.anchor[0];
  let travel = 0;
  let moves = 0;
  let resets = 0;
  const collect = events => {
    for (const e of events) {
      if (e.pointerId !== VIRTUAL_IDS.aim) continue;
      if (e.type === 'down') { anchor = e.x; }
      if (e.type === 'up') { resets++; }
      if (e.type === 'move') { travel += Math.abs(e.x - anchor); moves++; }
    }
  };
  collect(c.aimDown());
  collect(c.aim(total, 0, 1));
  collect(c.onPresent(2));
  for (let i = 0; i < 120; i++) {
    collect(c.onPresent(10 + i));
    if (c.state.aimStage === null && Math.abs(c.state.aimPoint[0] - c.state.aimDesired[0]) <= 1) break;
  }
  assert.ok(resets > 0, 'at least one reset occurred');
  assert.ok(c.state.aimDesired[0] <= SURFACE.width - 1, 'huge delta resolved');
  assert.ok(Math.abs(travel - total) <= moves, `integrated travel ${travel} vs ${total}`);
});

test('fast direction change during an active reset accumulates instead of steering stale', () => {
  const c = armed();
  c.aimDown();
  c.aim(100, 0, 1); c.onPresent(2);
  c.aim(400, 0, 3); // begins edge reset toward the right
  assert.equal(c.state.aimStage, 'up');
  c.aim(-600, 0, 4); // reverse before the reset completes
  const target = c.state.aimDesired[0];
  assert.ok(target < 1734, `reversed target ${target}`);
  for (let i = 0; i < 12; i++) c.onPresent(20 + i);
  assert.equal(c.state.aimStage, null);
  assert.ok(c.state.aimPoint[0] < 1734, 'final visible point follows the reversal');
});

test('fractional aim deltas accumulate across presents', () => {
  const c = armed();
  c.aimDown();
  c.aim(0.4, 0, 1);
  c.aim(0.4, 0, 2);
  assert.ok(Math.abs(c.state.aimDesired[0] - (1734.8)) < 1e-6);
  const events = c.onPresent(3);
  assert.deepEqual(events.map(e => e.action), ['MOVE']);
  assert.equal(events[0].x, 1735);
});

test('aim remains finite and bounded; zero delta is inert', () => {
  const c = armed();
  c.aimDown();
  assert.deepEqual(c.aim(0, 0, 1), []);
  assert.deepEqual(c.aim(Number.POSITIVE_INFINITY, Number.NaN, 2), [], 'nonfinite sanitized before zero check');
  c.aim(50, Number.NaN, 3);
  const flushed = c.onPresent(4);
  assert.equal(flushed.every(e => e.x >= 0 && e.x < SURFACE.width && e.y >= 0 && e.y < SURFACE.height), true);
  assert.equal(Number.isFinite(c.state.aimDesired[0]), true);
});

test('fire is explicit only; keyboard input alone never fires', () => {
  const c = armed();
  c.keyDown('KeyW', 1); c.keyDown('KeyD', 2); c.onPresent(3);
  assert.equal(c.state.fireActive, false);
  assert.deepEqual(c.fireDown(4).map(sig), [`DOWN:${VIRTUAL_IDS.fire}:1702:862`]);
  assert.deepEqual(c.fireUp(5).map(sig), [`UP:${VIRTUAL_IDS.fire}:1702:862`]);
});

test('cleanup releases move, aim and fire once and is idempotent', () => {
  const c = armed();
  c.keyDown('KeyW', 1); c.onPresent(2); c.aimDown(3); c.fireDown(4);
  const first = c.disable(5, 'lock-lost');
  assert.deepEqual([...new Set(first.map(e => e.pointerId))].sort((a, b) => a - b),
                   [VIRTUAL_IDS.move, VIRTUAL_IDS.aim, VIRTUAL_IDS.fire]);
  assert.deepEqual(c.disable(6, 'lock-lost'), []);
  assert.deepEqual(c.onPresent(7), []);
  assert.deepEqual(c.state.held, []);
});

test('adapter gate: releases reach runtime after DOM lock loss, stopped skips', () => {
  const received = [];
  let allowed = true, stopped = false;
  const runtime = { stats: {}, dispatchPointer: e => received.push(e) };
  const dispatch = createDesktopDispatch({
    runtime, canInject: () => allowed, isStopped: () => stopped,
  });
  assert.equal(dispatch({ type: 'down' }), true);
  allowed = false;
  assert.equal(dispatch({ type: 'move' }), false);
  assert.equal(dispatch({ type: 'up' }), true);
  assert.equal(dispatch({ type: 'cancel' }), true);
  stopped = true;
  assert.equal(dispatch({ type: 'cancel' }), false);
  assert.deepEqual(received.map(e => e.type), ['down', 'up', 'cancel']);
});

test('cleanup cancels emitted while local capture closes enter the adapter', () => {
  const received = [];
  let allowed = true;
  const runtime = { stats: {}, dispatchPointer: e => received.push(e) };
  const dispatch = createDesktopDispatch({ runtime, canInject: () => allowed });
  const c = createDesktopControls({ dispatch });
  c.enable(); c.armFire();
  c.keyDown('KeyD', 1); c.aimDown(2); c.fireDown(3);
  allowed = false;
  c.disable(4, 'blur');
  assert.deepEqual(received.filter(e => e.type === 'cancel').map(e => e.pointerId),
                   [VIRTUAL_IDS.move, VIRTUAL_IDS.aim, VIRTUAL_IDS.fire]);
});

test('Escape ownership: paired ordinary keys forward BACK; capture/stray keys do not', () => {
  const gate = createEscapeGate();
  assert.equal(gate.keydown(false), true);
  assert.equal(gate.keyup(), true);
  assert.equal(gate.keyup(), false);
  assert.equal(gate.keydown(true), false);
  assert.equal(gate.keyup(), false);
  assert.equal(gate.keydown(false), true);
  gate.clear();
  assert.equal(gate.keyup(), false);
});

test('Escape auto-repeat keydown is ignored after capture exit', () => {
  assert.equal(ignoreRepeatedEscape({ code: 'Escape', type: 'keydown', repeat: true }), true);
  assert.equal(ignoreRepeatedEscape({ code: 'Escape', type: 'keydown', repeat: false }), false);
  assert.equal(ignoreRepeatedEscape({ code: 'Escape', type: 'keyup', repeat: true }), false);
  assert.equal(ignoreRepeatedEscape({ code: 'KeyW', type: 'keydown', repeat: true }), false);
});

test('fractional aim is stable across repeated presents (no wrap cycles)', () => {
  const c = armed();
  c.aimDown();
  c.aim(0.4, 0.4, 1);
  c.onPresent(2);
  const desired = c.state.aimDesired.slice();
  for (let i = 0; i < 8; i++) {
    assert.deepEqual(c.onPresent(10 + i), [], 'no repeated UP/DOWN/edge wrap');
  }
  assert.deepEqual(c.state.aimDesired, desired);
  assert.equal(c.state.aimStage, null);
  assert.equal(c.state.aimContactDown, true);
});

test('no aim cancel in the frame after the contact was lifted', () => {
  const c = armed();
  c.aimDown();
  c.aim(100, 0, 1); c.onPresent(2);
  c.aim(400, 0, 3); // edge move
  const up = c.onPresent(4);
  assert.deepEqual(up.map(e => e.action), ['UP']);
  assert.equal(c.state.aimContactDown, false);
  const cancels = c.releaseAll(5, 'blur').filter(e => e.pointerId === VIRTUAL_IDS.aim);
  assert.deepEqual(cancels, [], 'contact already up must not receive cancel');
});

test('modifier keys release held WASD without disabling capture', () => {
  const c = armed();
  c.keyDown('KeyW', 1); c.onPresent(2);
  assert.deepEqual(c.releaseKeys(3, 'modifier').map(sig), [`UP:${VIRTUAL_IDS.move}:194:655`]);
  assert.deepEqual(c.state.held, []);
  assert.equal(c.active, true);
  assert.deepEqual(c.keyUp('KeyW', 4), []);
});

test('arrows and their WASD equivalents hold the same direction', () => {
  const c = armed();
  c.keyDown('ArrowDown', 1);
  assert.deepEqual(c.onPresent(2).map(e => [e.x, e.y]), [[194, 1067]]);
  assert.deepEqual(c.keyDown('KeyS', 3), []);
  assert.deepEqual(c.keyUp('ArrowDown', 4), []);
  assert.deepEqual(c.keyDown('ArrowRight', 5).map(e => [e.x, e.y]), [[328, 1008]]);
});

test('right release ends only aim, including during a pending reanchor', () => {
  const c = armed();
  c.keyDown('KeyW'); c.fireDown(); c.aimDown(); c.onPresent();
  assert.deepEqual(c.aimUp().map(e => [e.type, e.pointerId]), [['up', VIRTUAL_IDS.aim]]);
  assert.deepEqual(c.aim(10, 0), []);
  c.aimDown(); c.aim(400, 0); c.onPresent();
  assert.deepEqual(c.onPresent().map(e => e.type), ['up']);
  assert.deepEqual(c.aimUp(), []);
  assert.deepEqual(c.onPresent(), [], 'released button must not create another DOWN');
  assert.deepEqual(c.state.held, ['KeyW']);
  assert.equal(c.state.fireActive, true);
});

test('modified key events are detected so shortcuts never become captured WASD', () => {
  assert.equal(isModifiedKeyEvent({ metaKey: true, code: 'KeyW', type: 'keydown' }), true);
  assert.equal(isModifiedKeyEvent({ ctrlKey: true, code: 'KeyD', type: 'keyup' }), true);
  assert.equal(isModifiedKeyEvent({ altKey: true, code: 'KeyS' }), true);
  assert.equal(isModifiedKeyEvent({ code: 'KeyW', type: 'keydown' }), false);
  assert.equal(isModifiedKeyEvent({ code: 'Escape', type: 'keyup', repeat: true }), false);
  assert.equal(ignoreRepeatedEscape({ code: 'Escape', type: 'keydown', repeat: true, ctrlKey: true }), true);
});

// ---------------------------------------------------------------------------
// Analog left stick (setStick / stickTarget)
// ---------------------------------------------------------------------------

test('stickTarget clamps to the measured D-pad radii and centres to null', () => {
  assert.deepEqual(MOVE_RADII, { x: 189, y: 207 }, 'radii measured from the key contacts');
  assert.deepEqual(stickTarget(1, 0), TOUCH.move.KeyD);
  assert.deepEqual(stickTarget(-1, 0), TOUCH.move.KeyA);
  assert.deepEqual(stickTarget(0, 1), TOUCH.move.KeyW);
  // Down is the one axis with a measured asymmetry: KeyS sits 205 px below the
  // centre but MOVE_RADII.y is measured from KeyW (207 px above it), so a full
  // back deflection lands 2 px past KeyS. Pinned here so it cannot drift.
  assert.deepEqual(stickTarget(0, -1),
    [TOUCH.move.center[0], TOUCH.move.center[1] + MOVE_RADII.y]);
  assert.equal(stickTarget(0, -1)[1] - TOUCH.move.KeyS[1], 2);

  // Length is clamped, so over-long input lands exactly on the unit point.
  assert.deepEqual(stickTarget(3, 4), stickTarget(0.6, 0.8));
  assert.deepEqual(stickTarget(-7, 0), stickTarget(-1, 0));
  assert.deepEqual(stickTarget(0.6, 0.8), [194 + 0.6 * 189, 862 - 0.8 * 207]);

  // Centred / sub-epsilon / non-finite input is a release, never a target.
  assert.equal(stickTarget(0, 0), null);
  assert.equal(stickTarget(1e-7, -1e-7), null);
  assert.deepEqual(stickTarget(Number.NaN, 1), TOUCH.move.KeyW);
  assert.equal(stickTarget(Number.POSITIVE_INFINITY, 0), null, 'a non-finite axis cannot steer');
});

test('setStick lands on the same points as the equivalent keys', () => {
  // keyed() presses keys and drains the anchor frame; stick() does the same
  // through the analog path. Both settle after one present.
  const keyed = codes => {
    const c = armed();
    codes.forEach((code, i) => c.keyDown(code, i + 1));
    c.onPresent(10);
    return c.state.movePoint;
  };
  const stick = (x, y) => {
    const c = armed();
    c.setStick(x, y, 1);
    c.onPresent(2);
    return c.state.movePoint;
  };
  assert.deepEqual(stick(1, 0), keyed(['KeyD']));
  assert.deepEqual(stick(-1, 0), keyed(['KeyA']));
  assert.deepEqual(stick(0, 1), keyed(['KeyW']));
  assert.deepEqual([stick(0, -1)[0]], [keyed(['KeyS'])[0]]);
  assert.ok(Math.abs(stick(0, -1)[1] - keyed(['KeyS'])[1]) <= 2, 'back axis within the measured asymmetry');

  // A full diagonal is the same point as the equivalent key pair.
  assert.deepEqual(stick(1, 1), keyed(['KeyW', 'KeyD']));
  assert.deepEqual(stick(-1, -1), keyed(['KeyS', 'KeyA']));
  assert.deepEqual(stick(1, 1), [328, 716]);
  assert.deepEqual(stick(1, 0.4), stick(1 / Math.hypot(1, 0.4), 0.4 / Math.hypot(1, 0.4)));
});

test('setStick opens one anchor down, moves per present and lifts exactly once', () => {
  const c = armed();
  assert.deepEqual(c.setStick(0, 0, 1), [], 'a centred stick with no contact is inert');
  assert.equal(c.state.moveDown, false);

  const down = c.setStick(1, 0, 2);
  assert.deepEqual(down.map(sig), [`DOWN:${VIRTUAL_IDS.move}:194:862`],
    'the anchor frame precedes the far MOVE, exactly like a key press');
  assert.deepEqual(c.onPresent(3).map(sig), [`MOVE:${VIRTUAL_IDS.move}:383:862`]);
  assert.deepEqual(c.onPresent(4), [], 'a held stick does not re-emit');
  assert.deepEqual(c.setStick(1, 0, 5), [], 'unchanged deflection emits nothing');

  const up = c.setStick(0, 0, 6);
  assert.deepEqual(up.map(sig), [`UP:${VIRTUAL_IDS.move}:383:862`]);
  assert.equal(c.state.moveDown, false);
  assert.deepEqual(c.setStick(0, 0, 7), [], 'no contact existed to lift');
  assert.deepEqual(c.onPresent(8), []);
});

test('a deflected stick wins over held keys and hands the contact back when centred', () => {
  const c = armed();
  c.keyDown('KeyW', 1); c.onPresent(2);
  assert.deepEqual(c.setStick(1, 0, 3).map(sig), [`MOVE:${VIRTUAL_IDS.move}:383:862`],
    'the stick takes the existing contact over without re-opening it');
  assert.deepEqual(c.keyUp('KeyW', 4), [],
    'keyUp while the stick is deflected must not move or end the contact');
  assert.equal(c.state.moveDown, true);
  assert.deepEqual(c.state.movePoint, [383, 862]);
  assert.deepEqual(c.setStick(0, 0, 5).map(sig), [`UP:${VIRTUAL_IDS.move}:383:862`],
    'centring with no keys held ends the contact');

  const d = armed();
  d.keyDown('KeyW', 1); d.keyDown('KeyD', 2); d.onPresent(3);
  assert.deepEqual(d.state.movePoint, [328, 716]);
  assert.deepEqual(d.setStick(-1, 0, 4).map(sig), [`MOVE:${VIRTUAL_IDS.move}:5:862`]);
  assert.deepEqual(d.setStick(0, 0, 5).map(sig), [`MOVE:${VIRTUAL_IDS.move}:328:716`],
    'centring the stick hands the contact back to the still-held keys');
  assert.deepEqual(d.state.held, ['KeyW', 'KeyD']);
  assert.deepEqual(d.keyUp('KeyW', 6).map(sig), [`MOVE:${VIRTUAL_IDS.move}:383:862`]);
  assert.deepEqual(d.keyUp('KeyD', 7).map(sig), [`UP:${VIRTUAL_IDS.move}:383:862`]);

  // Keys pressed while the stick owns the contact are remembered, not applied.
  const e = armed();
  e.setStick(1, 0, 1); e.onPresent(2);
  assert.deepEqual(e.keyDown('KeyA', 3), [], 'key presses stay remembered under the stick');
  assert.deepEqual(e.state.movePoint, [383, 862]);
  assert.deepEqual(e.setStick(0, 0, 4).map(sig), [`MOVE:${VIRTUAL_IDS.move}:5:862`]);
});

// ---------------------------------------------------------------------------
// Analog right stick (aimAxis / aimAxisEnd)
// ---------------------------------------------------------------------------

test('aimAxis opens exactly one aim contact and accumulates deltas', () => {
  const c = armed();
  assert.deepEqual(c.aimAxis(0, 0, 1), [], 'zero delta is inert');
  assert.equal(c.state.aimActive, false);

  const opened = c.aimAxis(12, -4, 2);
  assert.deepEqual(opened.map(sig), [`DOWN:${VIRTUAL_IDS.aim}:1734:678`]);
  assert.equal(opened.filter(e => e.type === 'down').length, 1);
  assert.equal(c.state.aimActive, true);
  assert.equal(c.state.aimContactDown, true);
  assert.equal(c.state.aimAxisEngaged, true);
  assert.deepEqual(c.state.aimDesired, [1746, 674]);

  assert.deepEqual(c.aimAxis(3, 2, 3), [], 'later deltas wait for the present frame');
  assert.deepEqual(c.state.aimDesired, [1749, 676], 'deltas accumulate into aimDesired');
  assert.deepEqual(c.onPresent(4).map(sig), [`MOVE:${VIRTUAL_IDS.aim}:1749:676`]);
  // Once the staging frame has passed, a new delta moves on the same tick.
  assert.deepEqual(c.aimAxis(1, 0, 5).map(sig), [`MOVE:${VIRTUAL_IDS.aim}:1750:676`]);
  assert.deepEqual(c.state.aimDesired, [1750, 676]);
});

test('aimAxisEnd ends only the contact the axis opened', () => {
  const c = armed();
  c.aimAxis(10, 0, 1);
  assert.deepEqual(c.aimAxisEnd(2).map(sig), [`UP:${VIRTUAL_IDS.aim}:1734:678`]);
  assert.equal(c.state.aimActive, false);
  assert.equal(c.state.aimAxisEngaged, false);
  assert.deepEqual(c.aimAxisEnd(3), [], 'nothing left to end');
  assert.deepEqual(c.aimAxis(0, 0, 4), []);

  // A mouse-owned contact survives the axis teardown.
  const m = armed();
  assert.deepEqual(m.aimDown(1).map(sig), [`DOWN:${VIRTUAL_IDS.aim}:1734:678`]);
  m.aim(20, 0, 2);
  assert.deepEqual(m.aimAxisEnd(3), [], 'no axis-owned contact to end');
  assert.equal(m.state.aimActive, true);
  assert.equal(m.state.aimContactDown, true);
  assert.equal(m.state.aimAxisEngaged, false);
  const moved = m.onPresent(4);
  assert.deepEqual(moved.map(e => [e.action, e.x, e.y]), [['MOVE', 1754, 678]],
    'the mouse contact keeps steering after aimAxisEnd');
});

// ---------------------------------------------------------------------------
// Digital trigger (setFire) — shared ownership with the mouse button
// ---------------------------------------------------------------------------

test('setFire is one edge-triggered down/up pair', () => {
  const c = armed();
  assert.deepEqual(c.setFire(true, 1).map(sig), [`DOWN:${VIRTUAL_IDS.fire}:1702:862`]);
  assert.deepEqual(c.setFire(true, 2), [], 'a held trigger fires once');
  assert.deepEqual(c.setFire(false, 3).map(sig), [`UP:${VIRTUAL_IDS.fire}:1702:862`]);
  assert.equal(c.state.fireActive, false);
  assert.deepEqual(c.setFire(false, 4), [], 'an unheld trigger is inert');
});

test('setFire shares fire ownership with the mouse without releasing its contact', () => {
  const c = armed();
  c.fireDown(1);
  assert.deepEqual(c.setFire(true, 2), [], 'the contact is already open');
  assert.deepEqual(c.setFire(false, 3), [], 'releasing the trigger keeps the mouse contact');
  assert.equal(c.state.fireActive, true);
  assert.deepEqual(c.state.fireOwners, ['pointer']);

  c.setFire(true, 4);
  assert.deepEqual(c.state.fireOwners.sort(), ['gamepad', 'pointer']);
  assert.deepEqual(c.fireUp(5), [], 'releasing the mouse keeps the trigger contact');
  assert.equal(c.state.fireActive, true);
  assert.deepEqual(c.state.fireOwners, ['gamepad']);
  assert.deepEqual(c.setFire(false, 6).map(sig), [`UP:${VIRTUAL_IDS.fire}:1702:862`]);
  assert.equal(c.state.fireActive, false);
});

test('releaseAll clears every fire owner and disarms the trigger', () => {
  const c = armed();
  c.fireDown(1); c.setFire(true, 2);
  const cancelled = c.releaseAll(3, 'blur');
  assert.deepEqual(cancelled.map(e => [e.type, e.pointerId]), [['cancel', VIRTUAL_IDS.fire]]);
  assert.deepEqual(c.state.fireOwners, []);
  assert.equal(c.state.fireActive, false);
  assert.deepEqual(c.setFire(true, 4), [], 'releaseAll disarms fire exactly like disable()');
});

// ---------------------------------------------------------------------------
// Gamepad helpers (pure)
// ---------------------------------------------------------------------------

function fakePad(opts = {}) {
  const buttons = Array.from({ length: 17 }, () => ({ pressed: false, value: 0 }));
  for (const i of opts.pressed || []) buttons[i] = { pressed: true, value: 1 };
  for (const [i, v] of Object.entries(opts.values || {})) {
    buttons[Number(i)] = { pressed: v >= PAD.FIRE_THRESHOLD, value: v };
  }
  return {
    id: opts.id || 'fake-pad', index: 0, mapping: opts.mapping || PAD.MAPPING,
    connected: opts.connected !== false, axes: (opts.axes || [0, 0, 0, 0]).slice(), buttons,
  };
}

function recorder() {
  const calls = [];
  const push = name => (...args) => { calls.push([name, ...args]); };
  return {
    calls, names: () => calls.map(c => c[0]),
    setStick: push('setStick'), aimAxis: push('aimAxis'),
    aimAxisEnd: push('aimAxisEnd'), setFire: push('setFire'),
  };
}

test('applyDeadzone is radial and preserves direction outside the ring', () => {
  assert.deepEqual(applyDeadzone(0.1, 0.1), [0, 0], 'inside the radial deadzone');
  assert.deepEqual(applyDeadzone(0, 0), [0, 0]);
  assert.deepEqual(applyDeadzone(0.05, 0.05, 0.15), [0, 0]);

  const [x1, y1] = applyDeadzone(0.3, 0.4);
  assert.ok(Math.abs(Math.hypot(x1, y1) - (0.5 - 0.15) / 0.85) < 1e-9, 'travel is rescaled');
  assert.ok(Math.abs(x1 / y1 - 0.3 / 0.4) < 1e-9, 'direction preserved');
  assert.deepEqual(applyDeadzone(1, 0), [1, 0]);
  assert.ok(Math.abs(Math.hypot(...applyDeadzone(0.8, 0.8)) - 1) < 1e-9, 'saturates at unit length');
  assert.deepEqual(applyDeadzone(-1, 0), [-1, 0]);
  assert.deepEqual(applyDeadzone(Number.NaN, 0.5), [0, (0.5 - 0.15) / 0.85],
    'a non-finite axis reads as centred while the good axis survives');
});

test('axisValue/buttonValue/isPressed read injected fake pads defensively', () => {
  const p = fakePad({ axes: [0.25, -0.5, 0.75, 1] });
  p.buttons[7] = { pressed: true, value: 0.8 };
  p.buttons[0] = true;
  p.buttons[1] = { pressed: false };
  p.buttons[2] = 0.4;
  p.buttons[3] = { value: 1.7 };

  assert.equal(axisValue(p, 0), 0.25);
  assert.equal(axisValue(p, 1), -0.5);
  assert.equal(axisValue(p, 9), 0, 'missing index');
  assert.equal(axisValue({ axes: [Number.NaN] }, 0), 0, 'non-finite axis');
  assert.equal(axisValue(null, 0), 0);
  assert.equal(axisValue({}, 0), 0);

  assert.equal(buttonValue(p, 7), 0.8, 'analog trigger value');
  assert.equal(buttonValue(p, 0), 1, 'legacy boolean button');
  assert.equal(buttonValue(p, 1), 0, 'pressed:false without a value');
  assert.equal(buttonValue(p, 2), 0.4, 'numeric button');
  assert.equal(buttonValue(p, 3), 1, 'clamped to 1');
  assert.equal(buttonValue(p, 16), 0, 'unpressed default');
  assert.equal(buttonValue(null, 0), 0);
  assert.equal(buttonValue({ buttons: [] }, 4), 0);

  assert.equal(isPressed(p, 7), true);
  assert.equal(isPressed(p, 2), false, '0.4 is below the fire threshold');
  assert.equal(isPressed(p, 2, 0.4), true);
  assert.equal(isPressed(p, 16), false);
});

test('leftVector combines stick and D-pad in the desktop sign convention', () => {
  assert.deepEqual(leftVector(fakePad()), [0, 0]);
  assert.deepEqual(leftVector(fakePad({ pressed: [PAD.BUTTON.DUP] })), [0, 1], 'd-pad up is forward');
  assert.deepEqual(leftVector(fakePad({ pressed: [PAD.BUTTON.DDOWN] })), [0, -1]);
  assert.deepEqual(leftVector(fakePad({ pressed: [PAD.BUTTON.DRIGHT] })), [1, 0]);
  assert.deepEqual(leftVector(fakePad({ pressed: [PAD.BUTTON.DLEFT] })), [-1, 0], 'd-pad only');
  assert.deepEqual(leftVector(fakePad({ pressed: [PAD.BUTTON.DUP, PAD.BUTTON.DDOWN] })), [0, 0]);

  const [dx, dy] = leftVector(fakePad({ pressed: [PAD.BUTTON.DUP, PAD.BUTTON.DRIGHT] }));
  assert.ok(Math.abs(dx - Math.SQRT1_2) < 1e-9 && Math.abs(dy - Math.SQRT1_2) < 1e-9);
  assert.ok(Math.abs(Math.hypot(dx, dy) - 1) < 1e-9, 'diagonal is normalized');

  // Stick up/right: axes[1] is negative when the stick is pushed up.
  const [sx, sy] = leftVector(fakePad({ axes: [0.9, -0.2, 0, 0] }));
  assert.ok(sx > 0, 'right is +x');
  assert.ok(sy > 0, 'up is +y after sign conversion');
  assert.ok(Math.hypot(sx, sy) <= 1);

  // D-pad and stick sum, then normalize.
  const [mx, my] = leftVector(fakePad({ axes: [0.9, 0, 0, 0], pressed: [PAD.BUTTON.DRIGHT] }));
  assert.ok(mx > 0);
  assert.ok(Math.abs(Math.hypot(mx, my) - 1) < 1e-9);
});

test('aimDelta scales by frame time and sensitivity and dies inside the deadzone', () => {
  const right = (x, y) => fakePad({ axes: [0, 0, x, y] });
  const [ax, ay] = aimDelta(right(1, 0), 16);
  assert.ok(Math.abs(ax - PAD.AIM_SENSITIVITY * 16) < 1e-9, `ax ${ax}`);
  assert.equal(ay, 0);

  // Vertical sign matches the mouse route exactly: aimDesired is screen space
  // (y grows down) and a stick pushed up reports axis 1 = -1, so the delta must
  // be negative -- the same value mousemove would deliver for movementY < 0.
  const [ux, uy] = aimDelta(right(0, -1), 16);
  assert.equal(ux, 0);
  assert.ok(uy < 0, `stick up aims up (dy ${uy})`);
  const [, dny] = aimDelta(right(0, 1), 16);
  assert.ok(dny > 0, 'stick down aims down');
  assert.equal(-uy, dny, 'the vertical axis is symmetric about the anchor');

  const [cx, cy] = aimDelta(right(1, 0), 1000);
  assert.ok(Math.abs(cx - PAD.AIM_SENSITIVITY * PAD.MAX_FRAME_MS) < 1e-9, 'stalled frame is clamped');
  assert.equal(cy, 0);
  assert.equal(Math.abs(aimDelta(right(1, 0), 0)[0]), 0, 'zero dt is inert');
  assert.equal(Math.abs(aimDelta(right(1, 0), -50)[0]), 0, 'negative dt is sanitized');
  assert.equal(Math.abs(aimDelta(right(1, 0), Number.NaN)[0]), 0);
  assert.ok(Math.abs(aimDelta(right(1, 0), 10, 2)[0] - 20) < 1e-9, 'sensitivity override');

  const [zx, zy] = aimDelta(right(0.1, 0.05), 16);
  assert.equal(Math.abs(zx) + Math.abs(zy), 0, 'right stick inside the deadzone never aims');
});

// ---------------------------------------------------------------------------
// Gamepad polling (createGamepadControls)
// ---------------------------------------------------------------------------

function pollLayer(controls, getGamepads, extra = {}) {
  return createGamepadControls({
    controls, getGamepads, window: null, document: null,
    requestFrame: () => 1, cancelFrame: () => {},
    ...extra,
  });
}

test('one poll drives setStick/aimAxis/setFire on the recording controls', () => {
  const pads = [fakePad({ axes: [0.9, 0.2, 0.5, 0], pressed: [PAD.BUTTON.RT] })];
  const controls = recorder();
  const layer = pollLayer(controls, () => pads, { isActive: () => true });
  layer.start();

  layer.tick(1000);
  assert.deepEqual(controls.names(), ['setStick', 'setFire'],
    'the first poll has no frame delta (no aim yet) and opens the trigger');
  const [sx, sy] = leftVector(pads[0]);
  assert.ok(Math.abs(controls.calls[0][1] - sx) < 1e-9);
  assert.ok(Math.abs(controls.calls[0][2] - sy) < 1e-9);
  assert.equal(controls.calls[0][3], 1000);
  assert.ok(sx > 0 && sy < 0, 'deflected right/down stick maps to +x/-y');
  assert.deepEqual([controls.calls[1][1], controls.calls[1][2]], [true, 1000]);

  layer.tick(1016);
  assert.deepEqual(controls.names(), ['setStick', 'setFire', 'aimAxis'],
    'an unchanged stick/trigger is not re-sent; aim starts with the first real dt');
  const aim = controls.calls.find(c => c[0] === 'aimAxis');
  const [dzx] = applyDeadzone(0.5, 0);
  assert.ok(Math.abs(aim[1] - dzx * PAD.AIM_SENSITIVITY * 16) < 1e-9, 'aim scaled by dt');
  assert.equal(Math.abs(aim[2]), 0);
  assert.equal(aim[3], 1016);

  layer.tick(1032);
  assert.deepEqual(controls.names().slice(-1), ['aimAxis'], 'aim keeps streaming while deflected');
  assert.equal(controls.names().filter(n => n === 'setFire').length, 1, 'fire is edge-triggered');

  const before = controls.calls.length;
  pads[0] = fakePad();
  layer.tick(1048);
  assert.deepEqual(controls.names().slice(before), ['setStick', 'aimAxisEnd', 'setFire'],
    'centring the sticks releases aim and fire once');
  assert.deepEqual(controls.calls.slice(before).map(c => c[1]),
    [0, 1048, false]);
});

test('stop() releases every contact this layer opened', () => {
  const pads = [fakePad({ axes: [0.9, 0.2, 0.5, 0], pressed: [PAD.BUTTON.RT] })];
  const controls = recorder();
  const layer = pollLayer(controls, () => pads, { isActive: () => true });
  layer.start();
  layer.tick(1000);
  layer.tick(1016);
  assert.ok(controls.names().includes('aimAxis'));
  controls.calls.length = 0;

  const status = layer.stop();
  assert.deepEqual(controls.names(), ['setStick', 'aimAxisEnd', 'setFire'],
    'stop releases stick, aim and fire');
  assert.deepEqual([controls.calls[0][1], controls.calls[0][2]], [0, 0]);
  assert.equal(controls.calls[2][1], false);
  assert.deepEqual(status.stick, [0, 0]);
  assert.equal(status.fire, false);
  assert.equal(status.running, false);
  assert.equal(status.releases, 1);
});

test('isActive() false emits nothing, and closing the gate mid-stream releases once', () => {
  const pads = [fakePad({ axes: [0.9, 0.2, 0.5, 0], pressed: [PAD.BUTTON.RT] })];
  const controls = recorder();
  let active = false;
  const layer = pollLayer(controls, () => pads, { isActive: () => active });
  layer.start();
  layer.tick(1000);
  layer.tick(1016);
  assert.deepEqual(controls.calls, [], 'inactive never opens a contact');
  assert.equal(layer.status.active, false);
  assert.deepEqual(layer.status.stick, [0, 0]);
  assert.equal(layer.status.fire, false);

  active = true;
  layer.tick(1032);
  layer.tick(1048);
  assert.ok(controls.names().includes('setStick'), 'the gate opening lets input through');
  controls.calls.length = 0;
  active = false;
  layer.tick(1064);
  assert.deepEqual(controls.names().sort(), ['aimAxisEnd', 'setFire', 'setStick'],
    'a closing gate releases what was applied exactly once');
  controls.calls.length = 0;
  layer.tick(1080);
  assert.deepEqual(controls.calls, [], 'staying inactive stays silent');
  layer.stop();
});

test('a missing Gamepad API is inert instead of fatal', () => {
  const controls = recorder();
  const layer = createGamepadControls({ controls, window: null, document: null,
    requestFrame: () => 1, cancelFrame: () => {} });
  assert.equal(layer.status.supported, false, 'no navigator.getGamepads in this host');
  assert.doesNotThrow(() => layer.start());
  assert.doesNotThrow(() => layer.tick(1));
  assert.doesNotThrow(() => layer.tick(17));
  assert.deepEqual(controls.calls, []);
  assert.equal(layer.status.connected, 0);
  assert.doesNotThrow(() => layer.stop());
  assert.equal(layer.status.running, false);
});

// ---------------------------------------------------------------------------
// Gamepad rAF loop, lifecycle, activation and diagnostics
// ---------------------------------------------------------------------------

test('start() polls on requestAnimationFrame and stop() cancels the loop', () => {
  const c = armed();
  const pads = [fakePad({ axes: [1, 0, 0, 0] })];
  const queued = [];
  let cancelled = 0;
  const layer = createGamepadControls({
    controls: c, getGamepads: () => pads, isActive: () => true,
    window: null, document: null,
    requestFrame: cb => { queued.push(cb); return queued.length; },
    cancelFrame: id => { cancelled++; queued.length = 0; },
  });
  assert.deepEqual(layer.tick(1), layer.tick(1), 'tick is inert before start()');
  assert.equal(c.state.moveDown, false);
  layer.start();
  assert.equal(queued.length, 1, 'start schedules exactly one frame');

  const frame = queued.shift();
  frame();
  assert.equal(c.state.moveDown, true, 'the frame polled the pad and opened the contact');
  assert.equal(queued.length, 1, 'the loop reschedules itself after every poll');
  assert.deepEqual(c.onPresent(1).map(sig), [`MOVE:${VIRTUAL_IDS.move}:383:862`]);

  const cancel = queued.shift();
  layer.stop();
  assert.equal(cancelled, 1, 'stop cancels the pending frame');
  assert.equal(layer.running, false);
  assert.deepEqual(c.state.held, []);
  assert.equal(c.state.moveDown, false, 'stop lifted the contact');
  cancel(); // a frame already in flight after stop must not reopen anything
  assert.equal(c.state.moveDown, false);
});

test('gamepad aim integrates frame time: two 60 Hz steps equal one 30 Hz step', () => {
  const run = steps => {
    const c = armed();
    let time = 0;
    const pads = [fakePad({ axes: [0, 0, 1, 0] })];
    const layer = pollLayer(c, () => pads, { isActive: () => true, now: () => time });
    layer.start();
    layer.tick(0); // priming frame: no delta yet
    for (const dt of steps) { time += dt; layer.tick(time); }
    const dx = c.state.aimDesired[0] - TOUCH.aim.anchor[0];
    const dy = c.state.aimDesired[1] - TOUCH.aim.anchor[1];
    c.onPresent(time);
    layer.stop();
    return [dx, dy];
  };
  const [smooth] = run([16.7, 16.7]);
  const [chunky] = run([33.4]);
  assert.ok(smooth > 0);
  assert.ok(Math.abs(smooth - chunky) < 1e-9, `frame-rate independent: ${smooth} vs ${chunky}`);
  assert.ok(Math.abs(smooth - PAD.AIM_SENSITIVITY * 33.4) < 1e-9, `scaled by dt: ${smooth}`);

  // Right stick up steers the aim point up the screen, exactly like the mouse.
  const up = armed();
  const pads = [fakePad({ axes: [0, 0, 0, -1] })];
  const layer = pollLayer(up, () => pads, { isActive: () => true });
  layer.start();
  layer.tick(0); layer.tick(16);
  assert.ok(up.state.aimDesired[1] < TOUCH.aim.anchor[1], 'up stick raises the aim');
  assert.ok(up.state.aimActive && up.state.aimAxisEngaged);
  const point = up.onPresent(16).filter(e => e.type === 'move').pop();
  assert.ok(point && point.y < TOUCH.aim.anchor[1]);
  layer.stop();
});

test('dom lifecycle: connected/disconnected, blur and hidden release contacts', () => {
  const listeners = {};
  const docListeners = {};
  const win = {
    addEventListener: (t, fn) => { (listeners[t] = listeners[t] || []).push(fn); },
    removeEventListener: (t, fn) => { listeners[t] = (listeners[t] || []).filter(f => f !== fn); },
  };
  const doc = {
    hidden: false,
    addEventListener: (t, fn) => { (docListeners[t] = docListeners[t] || []).push(fn); },
    removeEventListener: (t, fn) => { docListeners[t] = (docListeners[t] || []).filter(f => f !== fn); },
  };
  const pads = [fakePad({ axes: [1, 0, 1, 0], pressed: [PAD.BUTTON.RT] })];
  const controls = recorder();
  const layer = createGamepadControls({
    controls, getGamepads: () => pads, isActive: () => true,
    window: win, document: doc, requestFrame: () => 1, cancelFrame: () => {},
  });
  layer.start();
  assert.deepEqual(Object.keys(listeners).sort(),
    ['blur', 'gamepadconnected', 'gamepaddisconnected']);
  assert.deepEqual(Object.keys(docListeners), ['visibilitychange']);

  layer.tick(0); layer.tick(16);
  assert.ok(controls.names().includes('aimAxis'));
  controls.calls.length = 0;
  listeners.blur[0]();
  assert.deepEqual(controls.names().sort(), ['aimAxisEnd', 'setFire', 'setStick'],
    'blur releases stick, aim and fire');
  assert.deepEqual(layer.status.stick, [0, 0]);

  layer.tick(32); layer.tick(48); // deflected again after focus returns
  controls.calls.length = 0;
  doc.hidden = true;
  docListeners.visibilitychange[0]();
  assert.deepEqual(controls.names().sort(), ['aimAxisEnd', 'setFire', 'setStick'],
    'a hidden tab releases everything');
  doc.hidden = false;

  layer.tick(64); layer.tick(80);
  controls.calls.length = 0;
  listeners.gamepaddisconnected[0]({ gamepad: pads[0] });
  assert.deepEqual(controls.names().sort(), ['aimAxisEnd', 'setFire', 'setStick'],
    'unplugging the pad releases everything');
  controls.calls.length = 0;
  assert.doesNotThrow(() => listeners.gamepadconnected[0]({ gamepad: pads[0] }));

  layer.stop();
  for (const type of Object.keys(listeners)) {
    assert.equal(listeners[type].length, 0, `stop detaches the ${type} listener`);
  }
  assert.equal(docListeners.visibilitychange.length, 0, 'stop detaches the visibility listener');
});

test('Start/Menu requests activation once per press and only while inactive', () => {
  let active = false;
  let asked = 0;
  const pads = [fakePad({ pressed: [PAD.BUTTON.START] })];
  const controls = recorder();
  const layer = createGamepadControls({
    controls, getGamepads: () => pads, isActive: () => active,
    requestActivation: () => { asked++; active = true; },
    window: null, document: null, requestFrame: () => 1, cancelFrame: () => {},
  });
  layer.start();
  layer.tick(0);
  assert.equal(asked, 1, 'a Start press asks the page for capture');
  layer.tick(16);
  assert.equal(asked, 1, 'holding Start does not repeat');
  assert.deepEqual(controls.calls, [], 'the activation press itself emits nothing');

  pads[0] = fakePad(); // release Start, then press it again while active
  layer.tick(32);
  pads[0] = fakePad({ pressed: [PAD.BUTTON.START] });
  layer.tick(48);
  assert.equal(asked, 1, 'already-active capture is never re-requested');
  assert.equal(layer.status.activations, 1);
  layer.stop();

  // No callback wired: Start must stay harmless.
  const bare = createGamepadControls({
    controls, getGamepads: () => pads, isActive: () => false,
    window: null, document: null, requestFrame: () => 1, cancelFrame: () => {},
  });
  bare.start();
  assert.doesNotThrow(() => bare.tick(1));
  bare.stop();
});

test('status is JSON-safe and reports the connected pad snapshot', () => {
  const controls = recorder();
  const pads = [fakePad({ axes: [0.4, -0.6, 0.25, 0], pressed: [PAD.BUTTON.A] })];
  const layer = pollLayer(controls, () => pads, { isActive: () => true });
  layer.start();
  layer.tick(0);
  const snap = layer.status;
  assert.equal(snap.connected, 1);
  assert.equal(snap.pad.id, 'fake-pad');
  assert.equal(snap.pad.mapping, 'standard');
  assert.deepEqual(snap.pad.axes, [0.4, -0.6, 0.25, 0]);
  assert.deepEqual(snap.pad.buttons, [{ index: PAD.BUTTON.A, value: 1 }]);
  assert.equal(snap.supported, true);
  assert.equal(snap.running, true);
  assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap, 'strictly JSON-safe diagnostics');
  layer.stop();
  assert.equal(layer.status.running, false);
  assert.deepEqual(layer.status.stick, [0, 0]);
  assert.equal(layer.status.fire, false);
});

test('B/Circle is deliberately unbound: no brake contact exists in the model', () => {
  assert.deepEqual(PAD.UNBOUND_BUTTONS, [PAD.BUTTON.B]);
  const pads = [fakePad({ pressed: [PAD.BUTTON.B] })];
  const controls = recorder();
  const layer = pollLayer(controls, () => pads, { isActive: () => true });
  layer.start();
  layer.tick(0); layer.tick(16);
  assert.deepEqual(controls.calls, [], 'the brake button never fabricates input');
  layer.stop();
});

test('gamepad stop() lifts the real contacts through the dispatch bridge', () => {
  const seen = [];
  const c = createDesktopControls({ dispatch: e => seen.push(e) });
  c.enable(); c.armFire();
  let time = 0;
  const pads = [fakePad({ axes: [1, 0, 1, 0], pressed: [PAD.BUTTON.RT] })];
  const layer = pollLayer(c, () => pads, { isActive: () => true, now: () => time });
  layer.start();
  layer.tick(0); layer.tick(16);
  c.onPresent(16);
  const ids = [...new Set(seen.map(e => e.pointerId))].sort((a, b) => a - b);
  assert.deepEqual(ids, [VIRTUAL_IDS.move, VIRTUAL_IDS.aim, VIRTUAL_IDS.fire],
    'stick, aim and trigger reached dispatch with the virtual ids');
  assert.ok(seen.some(e => e.type === 'down' && e.pointerId === VIRTUAL_IDS.move));

  seen.length = 0;
  time = 32;
  layer.stop();
  assert.deepEqual(seen.map(e => [e.type, e.pointerId]).sort(),
    [['up', VIRTUAL_IDS.move], ['up', VIRTUAL_IDS.aim], ['up', VIRTUAL_IDS.fire]].sort());
  assert.equal(c.state.moveDown, false);
  assert.equal(c.state.aimActive, false);
  assert.equal(c.state.fireActive, false);
  assert.deepEqual(c.onPresent(40), [], 'nothing left to emit after stop');
});
