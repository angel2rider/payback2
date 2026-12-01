import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDesktopControls, createDesktopDispatch, createEscapeGate,
  VIRTUAL_IDS, TOUCH, SURFACE, ignoreRepeatedEscape, isModifiedKeyEvent,
} from './desktop_controls.mjs';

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
