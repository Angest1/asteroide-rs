import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { arrange, dateGroup, DEFAULTS, readPrefs } from '../frontend/js/radar/chat/chat-order.js';
import { dominant } from '../frontend/js/radar/chat/chat-nav.js';
import { countWork, foldedSteps, toRows, toSteps, toTurns } from '../frontend/js/radar/chat/chat-turns.js';

const ROLE = { u: 'user', a: 'assistant', t: 'thinking_summary', x: 'tool_event', s: 'system' };
let clock = 0;
const ev = (kind, sessionId = 'A', tool = undefined) => {
  clock += 1000;
  return { id: `${kind}${clock}`, seq: clock, role: ROLE[kind], sessionId, timestamp: clock, content: kind, metadata: { tool } };
};
const kinds = (text) => [...text].map((k) => ev(k));

describe('turns of the chat', () => {
  it('keeps the turn of an agent whole while others write in between', () => {
    const events = [ev('u', 'A'), ev('u', 'B'), ev('x', 'A'), ev('x', 'B'), ev('a', 'A'), ev('a', 'B')];
    const turns = toTurns(events);
    assert.deepEqual(turns.map((t) => [t.sessionId, t.events.length]), [['A', 2], ['B', 2]]);
  });

  it('starts a turn with each request, and takes messages in a row as one', () => {
    const turns = toTurns(kinds('uuxauxa'));
    assert.deepEqual(turns.map((t) => [t.users.length, t.events.length]), [[2, 2], [1, 2]]);
  });

  it('leaves the turns in progress last, by their start, so they do not swap places', () => {
    const live = { isLive: (id) => id !== 'C' };
    const events = [ev('x', 'A'), ev('x', 'B'), ev('x', 'C')];
    const order = () => toTurns(events, live).map((t) => t.sessionId).join('');
    assert.equal(order(), 'CAB');
    events.push(ev('x', 'A'));
    assert.equal(order(), 'CAB');
    events.push(ev('x', 'B'));
    assert.equal(order(), 'CAB');
  });

  it('only the last turn of a conversation can be in progress', () => {
    assert.deepEqual(toTurns(kinds('uaua'), { isLive: () => true }).map((t) => t.live), [false, true]);
  });

  it('as a tree puts the subagents after the agent that started them', () => {
    const events = [ev('x', 'sub'), ev('x', 'other'), ev('x', 'main')];
    const rootOf = (id) => (id === 'sub' ? 'main' : id);
    assert.deepEqual(toTurns(events, { rootOf }).map((t) => t.sessionId), ['main', 'sub', 'other']);
  });

  it('shows the work of an agent that has not written yet, and does not guess when an old turn started', () => {
    assert.deepEqual(toRows(toTurns(kinds('u'), { isLive: () => true })).map((r) => r.role), ['user', 'turn']);
    assert.deepEqual(toRows(toTurns(kinds('u'))).map((r) => r.role), ['user']);
    assert.equal(toRows(toTurns(kinds('xa')))[0].startedAt, 0);
  });

  it('a turn that answered but left a command working stays last and is not taken for a live one', () => {
    const two = [{ ...ev('u', 'A'), timestamp: 1 }, { ...ev('x', 'A'), timestamp: 2 }, { ...ev('a', 'A'), timestamp: 3 }, { ...ev('a', 'B'), timestamp: 9 }];
    const rows = toRows(toTurns(two, { backgroundOf: (id) => (id === 'A' ? [two[1]] : []) }));
    assert.deepEqual(rows.map((r) => r.sessionId), ['B', 'A', 'A']);
    assert.deepEqual([rows[2].live, rows[2].background.length, rows[0].background.length], [false, 1, 0]);
  });
});

describe('steps of a turn', () => {
  it('groups actions in a row with the thoughts between them', () => {
    const steps = toSteps(kinds('txtxaxs'));
    assert.deepEqual(steps.map((s) => [s.kind, s.events.length]), [['thought', 1], ['group', 3], ['text', 1], ['group', 1], ['note', 1]]);
  });

  it('folds all before the final answer, and nothing while the agent works', () => {
    const steps = toSteps(kinds('axa'));
    assert.equal(foldedSteps(steps, false), 2);
    assert.equal(foldedSteps(steps, true), 0);
    assert.equal(foldedSteps(toSteps(kinds('a')), false), 0);
    assert.equal(foldedSteps(toSteps(kinds('xx')), false), 0, 'a turn without an answer hides nothing');
  });

  it('counts each edited file once and says what failed', () => {
    const events = [
      ev('x', 'A', { action: 'edit', target: 'a.js' }), ev('x', 'A', { action: 'edit', target: 'a.js' }),
      ev('x', 'A', { command: 'ls', status: 'error' }), ev('x', 'A', { action: 'read', target: 'b.js' }), ev('t'),
    ];
    assert.deepEqual(countWork(events), { files: 1, commands: 1, actions: 1, thoughts: 1, failed: 1 });
  });
});

describe('list of conversations', () => {
  const now = new Date(2026, 5, 10, 12).getTime();
  const HOUR = 3_600_000;
  const list = [
    { id: '1', title: 'beta', workspace: 'E:\\x', lastActivityMs: now - 1000 },
    { id: '2', title: 'Alfa', workspace: '/home/y', lastActivityMs: now - 3 * HOUR, parentSessionId: '1' },
    { id: '3', title: 'gama 10', workspace: 'E:/x', lastActivityMs: now - 20 * HOUR },
    { id: '4', title: 'gama 9', workspace: '/home/y', lastActivityMs: now - 2 * HOUR },
  ];
  const run = (prefs) => arrange([...list], { ...DEFAULTS, ...prefs }, { isActive: (s) => s.id === '1', now })
    .map((g) => `${g.key}:${g.sessions.map((s) => s.id).join('')}`);

  it('sorts by activity or by name as people read it', () => {
    assert.deepEqual(run({}), [':1423']);
    assert.deepEqual(run({ sort: 'oldest' }), [':1324']);
    assert.deepEqual(run({ sort: 'name' }), [':1243']);
  });

  it('keeps the active ones first, by the start of their turn although others write later', () => {
    const active = (starts, prefs = {}) => arrange([...list], { ...DEFAULTS, ...prefs }, { isActive: (s) => s.id in starts, startOf: (s) => starts[s.id], now })
      .map((g) => `${g.key}:${g.sessions.map((s) => s.id).join('')}`);
    assert.deepEqual(active({ 3: 50, 4: 90 }), [':4312']);
    assert.deepEqual(active({ 3: 50, 4: 90 }, { sort: 'oldest' }), [':3421']);
    assert.deepEqual(active({ 2: 5 }, { group: 'project', sort: 'name' }), ['y:24', 'x:13']);
  });

  it('groups by date in the order of the sort, and by project whatever the slashes', () => {
    assert.deepEqual(run({ group: 'date' }), ['live:1', 'today:42', 'yesterday:3']);
    assert.deepEqual(run({ group: 'date', sort: 'oldest' }), ['live:1', 'yesterday:3', 'today:24']);
    assert.deepEqual(run({ group: 'project' }), ['x:13', 'y:42']);
    assert.equal(dateGroup(new Date(2026, 5, 10, 0, 30).getTime(), new Date(2026, 5, 10, 1, 0).getTime()), 'hour');
  });

  it('can leave only the active ones or hide the subagents', () => {
    assert.deepEqual(run({ active: true }), [':1']);
    assert.deepEqual(run({ subagents: false }), [':143']);
  });

  it('ignores saved choices it does not know', () => {
    assert.deepEqual(readPrefs('{"sort":"evil","group":"date","active":"yes"}'), { ...DEFAULTS, group: 'date' });
    assert.deepEqual(readPrefs('not json'), DEFAULTS);
    assert.deepEqual(readPrefs(null), DEFAULTS);
  });
});

it('the pinned request is the one that takes most of the view', () => {
  const spans = [{ top: -900, bottom: 100 }, { top: 100, bottom: 700 }, { top: 700, bottom: 900 }];
  assert.equal(dominant(spans, 0, 600), 1);
  assert.equal(dominant(spans, -800, 200), 0);
  assert.equal(dominant([], 0, 600), -1);
});
