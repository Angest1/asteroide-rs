import assert from 'node:assert/strict';
import { it } from 'node:test';

import { leafMarkX, RadarGraphCanvas } from '../frontend/js/radar/radar-graph.js';

it('turns the spinner of a graph card around the centre of what the card shows', () => {
  assert.equal(leafMarkX('image', true), 7 + 54 / 2, 'picture');
  assert.equal(leafMarkX('video', false), 8 + 34 / 2, 'video box');
  assert.equal(leafMarkX('audio', false), 8 + 34 / 2, 'sound box');
  assert.equal(leafMarkX('image', false), 24, 'picture still loading: the plain icon');
  assert.equal(leafMarkX(null, false), 24, 'code or command');
});

it('beats around the real border of every kind of card', () => {
  const beats = (kind) => {
    const drawn = [];
    const ctx = new Proxy({}, {
      get: (o, key) => (key in o ? o[key] : (...args) => { drawn.push([key, ...args]); }),
      set: (o, key, value) => { o[key] = value; return true; },
    });
    const node = { id: 'n', kind, phase: 'running', label: '' };
    RadarGraphCanvas.prototype.paintNodeMotion.call({
      hoveredId: null,
      selectedId: null,
      connectedNodeIds: () => null,
      cam: { x: 0, y: 0, zoom: 1 },
      pool: new Map([['n', { opacity: 1, x: 500, y: 300, scale: 0.5, data: node }]]),
      flash: { age: () => 0 },
    }, ctx, 0, { accent: '#a855f7' });
    const xs = drawn.filter(([name]) => name === 'moveTo' || name === 'lineTo' || name === 'arcTo' || name === 'roundRect');
    return { shape: JSON.stringify(xs), place: drawn.filter(([name]) => name === 'translate' || name === 'scale') };
  };
  assert.equal(beats('subagent').shape, beats('session').shape, 'a delegated agent has the card of an agent');
  assert.equal(beats('worktree').shape, beats('workspace').shape);
  assert.notEqual(beats('session').shape, beats('file').shape);
  assert.deepEqual(beats('subagent').place.slice(-2), [['translate', 500, 300], ['scale', 0.5, 0.5]], 'it follows the card while it grows');
});
