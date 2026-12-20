import test from 'node:test';
import assert from 'node:assert/strict';
import { createGlobeGesture, TOUCH_DRAG_THRESHOLD } from '../src/next/globe.mjs';

const pointer = (pointerId, clientX, clientY, pointerType = 'touch', button = 0) => ({
  pointerId,
  pointerType,
  button,
  clientX,
  clientY,
});

test('touch waits for a horizontal threshold and a tap never moves', () => {
  const g = createGlobeGesture();
  assert.equal(g.down(pointer(1, 100, 100)), true);
  assert.equal(g.move(pointer(1, 103, 102)), null, 'sub-threshold movement is ignored');
  assert.equal(g.dragging, false);
  assert.equal(g.up(pointer(1, 103, 102)), false, 'tap reports no drag');
  assert.equal(g.activePointerId, null);

  assert.equal(g.down(pointer(2, 100, 100)), true);
  assert.equal(g.move(pointer(2, 100, 100 + TOUCH_DRAG_THRESHOLD)), null);
  assert.equal(g.dragging, false, 'vertical swipe stays with the page');
  assert.equal(g.move(pointer(2, 100 + TOUCH_DRAG_THRESHOLD + 40, 100)), null, 'aborted swipe stays inert');
  assert.equal(g.up(pointer(2, 240, 100)), false);
});

test('horizontal touch drag rotates once and reports incremental movement', () => {
  const g = createGlobeGesture();
  g.down(pointer(1, 100, 100));
  const first = g.move(pointer(1, 100 + TOUCH_DRAG_THRESHOLD + 2, 102));
  assert.deepEqual(first, { dx: TOUCH_DRAG_THRESHOLD + 2, dy: 0 });
  assert.equal(g.dragging, true);
  assert.deepEqual(g.move(pointer(1, 150, 130)), { dx: 38, dy: 0 }, 'touch rotation stays horizontal');
  assert.equal(g.up(pointer(1, 150, 130)), true);
  assert.equal(g.activePointerId, null);
});

test('a second pointer is ignored until the active gesture ends', () => {
  const g = createGlobeGesture();
  g.down(pointer(1, 100, 100));
  g.move(pointer(1, 130, 100));
  assert.equal(g.down(pointer(2, 200, 200)), false);
  assert.equal(g.move(pointer(2, 260, 260)), null);
  assert.equal(g.up(pointer(2, 260, 260)), false);
  assert.equal(g.activePointerId, 1, 'lifting the ignored pointer preserves the active one');
  assert.deepEqual(g.move(pointer(1, 150, 100)), { dx: 20, dy: 0 });
  assert.equal(g.cancel(pointer(1, 150, 100)), true);
  assert.equal(g.activePointerId, null);
  assert.equal(g.cancel(pointer(2, 0, 0)), false, 'cancelling an already released pointer is a no-op');
});

test('a repeated pointerdown with the active id does not swallow its pointerup', () => {
  const g = createGlobeGesture();
  g.down(pointer(1, 100, 100));
  g.move(pointer(1, 130, 100));
  assert.equal(g.down(pointer(1, 130, 100, 'mouse', 2)), false, 'right button mid-drag is ignored');
  assert.equal(g.activePointerId, 1);
  assert.deepEqual(g.move(pointer(1, 150, 100)), { dx: 20, dy: 0 });
  assert.equal(g.up(pointer(1, 150, 100)), true, 'the active pointer still releases');
  assert.equal(g.activePointerId, null);
  assert.equal(g.down(pointer(1, 100, 100)), true, 'the same id can start a new gesture');
});

test('mouse and pen drag immediately; secondary mouse buttons are ignored', () => {
  const g = createGlobeGesture();
  assert.equal(g.down(pointer(7, 10, 10, 'mouse', 2)), false);
  assert.equal(g.activePointerId, null);
  assert.equal(g.down(pointer(7, 10, 10, 'mouse', 0)), true);
  assert.deepEqual(g.move(pointer(7, 15, 20, 'mouse')), { dx: 5, dy: 10 });
  assert.equal(g.up(pointer(7, 15, 20, 'mouse')), true);
  assert.equal(g.down(pointer(8, 10, 10, 'pen')), true);
  assert.deepEqual(g.move(pointer(8, 14, 12, 'pen')), { dx: 4, dy: 2 });
});

test('reset cancels an active or ignored pointer and leaves the next gesture usable', () => {
  const g = createGlobeGesture();
  g.down(pointer(1, 100, 100));
  g.down(pointer(2, 200, 200));
  assert.equal(g.reset(), true);
  assert.equal(g.activePointerId, null);
  assert.equal(g.move(pointer(1, 160, 100)), null);
  assert.equal(g.down(pointer(1, 100, 100)), true);
  assert.deepEqual(g.move(pointer(1, 140, 100)), { dx: 40, dy: 0 });
});
