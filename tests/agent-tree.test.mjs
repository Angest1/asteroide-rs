import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { agentTree } from '../frontend/js/radar/status/agent-tree.js';

const agent = (id, startedAtMs, over = {}) => ({ id, active: true, startedAtMs, lastSeenMs: startedAtMs, ...over });
const kid = (id, startedAtMs, parentSessionId, over) => agent(id, startedAtMs, { parentSessionId, ...over });
const waits = (s) => Boolean(s.waits);
const shape = (groups) => groups.map((g) => [g.root.id, g.working.map((s) => s.id), g.finished.map((s) => s.id)]);

describe('tree of the agents tab', () => {
  it('hangs the subagents from their orchestrator although they started later', () => {
    const all = [kid('k2', 30, 'boss'), kid('k1', 20, 'boss'), agent('boss', 10)];
    assert.deepEqual(shape(agentTree(all, all, waits)), [['boss', ['k1', 'k2'], []]]);
  });

  it('puts the finished ones apart, the latest first', () => {
    const all = [agent('boss', 1), kid('a', 2, 'boss', { active: false, lastSeenMs: 5 }), kid('b', 3, 'boss', { active: false, lastSeenMs: 9 }), kid('c', 4, 'boss')];
    assert.deepEqual(shape(agentTree(all, all, waits)), [['boss', ['c'], ['b', 'a']]]);
  });

  it('shows an orchestrator that is not recent when its subagent is', () => {
    const boss = agent('boss', 1, { active: false });
    const k = kid('k', 2, 'boss');
    assert.deepEqual(shape(agentTree([k], [boss, k], waits)), [['boss', ['k'], []]]);
  });

  it('keeps a subagent without a known parent as a card of its own', () => {
    const all = [kid('k', 2, 'gone')];
    assert.deepEqual(shape(agentTree(all, all, waits)), [['k', [], []]]);
  });

  it('draws every level under the root in one list', () => {
    const all = [agent('boss', 1), kid('k', 2, 'boss'), kid('kk', 3, 'k')];
    assert.deepEqual(shape(agentTree(all, all, waits)), [['boss', ['k', 'kk'], []]]);
  });

  it('orders the groups by their orchestrator, and first the one with an agent that waits for you', () => {
    const all = [agent('old', 1), agent('new', 5), kid('k', 9, 'old')];
    assert.deepEqual(agentTree(all, all, waits).map((g) => g.root.id), ['new', 'old']);
    all[2].waits = true;
    assert.deepEqual(agentTree(all, all, waits).map((g) => g.root.id), ['old', 'new']);
  });

  it('ends when two agents say that each launched the other', () => {
    const all = [kid('a', 1, 'b'), kid('b', 2, 'a')];
    const ids = agentTree(all, all, waits).flatMap((g) => [g.root, ...g.working]).map((s) => s.id);
    assert.deepEqual([...ids].sort(), ['a', 'b']);
  });
});
