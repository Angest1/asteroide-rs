import assert from 'node:assert/strict';
import { it } from 'node:test';

import { cardBox, planPieces, planStep, RadarGraphCanvas } from '../frontend/js/radar/radar-graph.js';
import { withPlans } from '../frontend/js/radar/radar-model.js';

const plan = (...states) => ({
  sessionId: 'a', done: states.filter((s) => s === 'completed').length, steps: states.map((state, i) => ({ state, text: `step ${i + 1}` })),
});

it('gives each agent its own plan and leaves the other nodes alone', () => {
  const nodes = [{ id: 'sess:a', kind: 'session' }, { id: 'sess:b', kind: 'session' }, { id: 'file:a', kind: 'file' }];
  const out = withPlans({ nodes }, [plan('pending'), { sessionId: 'b', done: 0, steps: [] }]).nodes;
  assert.equal(out[0].plan.steps[0].text, 'step 1');
  assert.equal(out[1].plan, undefined, 'a plan without steps is no plan');
  assert.equal(out[2].plan, undefined);
  assert.equal(nodes[0].plan, undefined, 'the snapshot of the other views is not touched');
});

it('shows the step in progress, else the next one, and none when all are done', () => {
  assert.equal(planStep(plan('completed', 'pending', 'in_progress')).text, 'step 3');
  assert.equal(planStep(plan('completed', 'pending', 'pending')).text, 'step 2');
  assert.equal(planStep(plan('completed', 'completed')), null);
});

it('fills the width with one piece per step, also with the longest plan', () => {
  for (const n of [1, 5, 60]) {
    const pieces = planPieces(plan(...Array(n).fill('pending')), 230);
    assert.equal(pieces.length, n);
    assert.ok(pieces.every((p) => p.w > 1), `${n} steps stay visible`);
    assert.ok(Math.abs(pieces.at(-1).x + pieces.at(-1).w - 230) < 1e-6);
  }
});

it('makes room for the plan in the card and in where it can be clicked', () => {
  const bare = { id: 'sess:a', kind: 'session' };
  const planned = { ...bare, plan: plan('in_progress') };
  const extra = (cardBox(planned).h - cardBox(bare).h) / 2;
  assert.ok(extra > 0);
  const hit = (data) => RadarGraphCanvas.prototype.hitTest.call({
    pool: new Map([['n', { x: 0, y: 0, opacity: 1, data }]]), screenToWorld: (x, y) => ({ x, y }),
  }, 0, cardBox(bare).h / 2 + extra - 1);
  assert.equal(hit(planned), planned);
  assert.equal(hit(bare), null);
});
