import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

/** A node that takes any call: nothing is painted here. */
const node = () => new Proxy(function stub() {}, {
  get: (target, key) => (key === Symbol.toPrimitive ? () => '' : key === Symbol.iterator ? function* none() {} : target[key] ?? node()),
  set: () => true,
  apply: () => node(),
});
globalThis.localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
globalThis.window ??= { matchMedia: () => ({ matches: false, addEventListener: () => {} }), addEventListener: () => {}, location: { hash: '', search: '', href: 'http://127.0.0.1/' } };
globalThis.document ??= { querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {}, createElement: node, createElementNS: node, createTextNode: node, documentElement: { dataset: {} } };
const { recentAgents } = await import('../frontend/js/radar/status/agents-card.js');
const { assignTraits, traitOf } = await import('../frontend/js/radar/status/agent-traits.js');
const { pose } = await import('../frontend/js/radar/status/mascot-canvas.js');
const { absoluteChangePath } = await import('../frontend/js/changes-view.js');

const now = Date.now();
const agent = (id, over = {}) => ({ id, provider: 'claude', active: true, phase: 'thinking', startedAtMs: now - 60_000, lastSeenMs: now, ...over });
const ids = (sessions) => recentAgents({ sessions }).map((s) => s.id);

describe('agents of the tab', () => {
  it('keep their place while they work, whoever acted last', () => {
    const a = agent('a', { startedAtMs: now - 90_000 });
    const b = agent('b');
    assert.deepEqual(ids([{ ...a, lastSeenMs: now }, { ...b, lastSeenMs: now - 500 }]), ['b', 'a']);
    assert.deepEqual(ids([{ ...a, lastSeenMs: now - 500 }, { ...b, lastSeenMs: now }]), ['b', 'a']);
  });

  it('move when their state changes', () => {
    const a = agent('a', { startedAtMs: now - 90_000 });
    assert.deepEqual(ids([{ ...a, phase: 'waiting_human' }, agent('b')]), ['a', 'b'], 'the one that needs a person goes first');
    assert.deepEqual(ids([a, agent('b', { active: false })]), ['a', 'b'], 'the one that rests goes last');
  });

  it('are painted once when a session comes twice', () => {
    assert.deepEqual(ids([agent('new'), agent('new')]), ['new']);
  });
});

describe('character of an agent', () => {
  it('wears the same accessory in every view', () => {
    const given = assignTraits([agent('x'), agent('y')]);
    assert.equal(traitOf('sess:x', 'claude'), given.get('x'));
    assert.equal(traitOf('y', 'claude'), given.get('y'));
    assert.equal(traitOf('z', 'claude', true), 'helper');
    assert.equal(traitOf('old', 'claude'), traitOf('old', 'claude'), 'an old session keeps the same one');
  });

  it('moves at work and stays still without a clock', () => {
    const still = { x: 0, y: 0, turn: 0, sx: 1, sy: 1 };
    for (const phase of ['thinking', 'exploring', 'editing', 'planning', 'idle']) {
      assert.deepEqual(pose(phase, null), still, phase);
      assert.notDeepEqual(pose(phase, 300), pose(phase, 700), phase);
    }
  });
});

it('writes the path of a change without the prefix of long Windows paths', () => {
  assert.equal(absoluteChangePath({ path: 'a/b.txt' }, '\\\\?\\E:\\demo\\'), 'E:/demo/a/b.txt');
  assert.equal(absoluteChangePath({ path: 'a/b.txt' }, 'E:/demo'), 'E:/demo/a/b.txt');
});
