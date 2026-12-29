import assert from 'node:assert/strict';
import { it } from 'node:test';

// The views ask the page about motion when they load.
globalThis.window ??= {};
const { tooltipPlace } = await import('../frontend/js/radar/radar-controls.js');
const { couplingLayout, rowsFirst } = await import('../frontend/js/radar/radar-coupling.js');

const stage = { width: 1000, height: 700 };
const box = { width: 200, height: 80 };

it('puts the tooltip beside the pointer, turns it at the edges and never covers the pointer', () => {
  assert.deepEqual(tooltipPlace({ x: 300, y: 200 }, box, stage), { left: 314, top: 214 });
  assert.deepEqual(tooltipPlace({ x: 980, y: 690 }, box, stage), { left: 766, top: 596 });
  const tiny = tooltipPlace({ x: 100, y: 40 }, box, { width: 210, height: 90 });
  assert.ok(tiny.left >= 0 && tiny.left + box.width <= 210, 'it stays inside a stage that hardly fits it');
});

it('centres the matrix and makes it grow with rows and columns until it fills the view', () => {
  const size = { width: 1200, height: 800 };
  const at = (rows, cols) => couplingLayout(size, rows, cols);
  const few = at(2, 2);
  assert.ok(Math.abs(few.x * 2 + few.blockW - size.width) < 1e-6);
  assert.ok(Math.abs(few.y * 2 + few.blockH - size.height) < 1e-6);
  const widths = [1, 3, 6, 18].map((n) => at(2, n).blockW);
  assert.deepEqual([...widths].sort((a, b) => a - b), widths);
  assert.ok(at(8, 2).blockH > few.blockH);
});

it('never draws outside the view, however small it is', () => {
  for (const size of [{ width: 360, height: 420 }, { width: 700, height: 500 }, { width: 1900, height: 900 }]) {
    for (const [rows, cols] of [[1, 1], [5, 9], [40, 90]]) {
      const l = couplingLayout(size, rows, cols, 90);
      assert.ok(l.x + l.blockW <= size.width && l.y + l.blockH <= size.height, `${size.width}x${size.height} with ${rows}x${cols}`);
      assert.ok(l.cellW >= 26 && l.cellH >= 30, 'a cell stays readable');
    }
  }
});

it('puts first the agents that touched what is shown', () => {
  const sessions = ['a', 'b', 'c'].map((sessionId) => ({ sessionId }));
  assert.deepEqual(rowsFirst(sessions, [new Set(['sess:c']), undefined]).map((s) => s.sessionId), ['c', 'a', 'b']);
});
