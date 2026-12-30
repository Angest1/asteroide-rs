import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { rootOf, splitRun, tie } from '../frontend/js/radar/chat/chat-threads.js';
import { toBlocks } from '../frontend/js/radar/radar-feed-model.js';
import { commandNode } from '../frontend/js/radar/radar-feed-rows.js';

const MIN = 60_000;
const say = (id, sessionId, role, minute) => ({ id, sessionId, role, timestamp: minute * MIN });
const act = (id, status = 'ok', endedAtMs = 1) => ({ id, role: 'tool_event', metadata: { tool: { status, endedAtMs } } });
const flags = (b) => [b.key, b.joined && 'joined', b.resumes && 'resumes', b.speaker && 'speaker', b.nested && 'nested'].filter(Boolean).join(' ');

describe('threads of the live chat', () => {
  it('joins what one conversation writes in a row, and after another task it is a normal card', () => {
    const blocks = toBlocks([
      say('1', 'A', 'user', 1), say('2', 'A', 'assistant', 1), say('3', 'A', 'tool_event', 1),
      say('4', 'B', 'assistant', 2), say('5', 'A', 'assistant', 3),
    ]);
    assert.deepEqual(tie(blocks, new Map()).map(flags), ['1 speaker', '2 joined speaker', '3 joined', '4 speaker', '5 speaker']);
  });

  it('says that a conversation goes on after one of its own subagents', () => {
    const sessions = new Map([['kid', { parentSessionId: 'A' }]]);
    const blocks = toBlocks([say('1', 'A', 'assistant', 0), say('2', 'kid', 'assistant', 1), say('3', 'A', 'assistant', 2)]);
    assert.deepEqual(tie(blocks, sessions).map(flags), ['1 speaker', '2 speaker nested', '3 resumes speaker']);
  });

  it('hangs a subagent only from a card of its own task', () => {
    const sessions = new Map([['kid', { parentSessionId: 'A' }]]);
    const blocks = toBlocks([
      say('1', 'kid', 'assistant', 0), say('2', 'other', 'assistant', 1),
      say('3', 'kid', 'assistant', 2), say('4', 'kid', 'tool_event', 2.5), say('5', 'A', 'assistant', 3), say('6', 'kid', 'tool_event', 4),
    ]);
    assert.deepEqual(tie(blocks, sessions).map((b) => Boolean(b.nested)), [false, false, false, false, false, true]);
  });

  it('starts a new card when the time it shows is another', () => {
    const blocks = toBlocks([say('1', 'A', 'assistant', 0), say('2', 'A', 'assistant', 0.9), say('3', 'A', 'assistant', 1)]);
    assert.deepEqual(tie(blocks, new Map()).map(flags), ['1 speaker', '2 joined', '3 resumes speaker']);
  });

  it('does not put actions of different minutes in one card', () => {
    const blocks = toBlocks([0, 0.5, 1, 1.2, 3].map((minute, i) => say(String(i), 'A', 'tool_event', minute)));
    assert.deepEqual(blocks.map((b) => b.events.map((e) => e.id).join('')), ['01', '23', '4']);
  });

  it('gives a subagent, at any level, the root of its task', () => {
    const sessions = new Map([['kid', { parentSessionId: 'boss' }], ['grandkid', { parentSessionId: 'kid' }]]);
    assert.equal(rootOf('grandkid', sessions), 'boss');
    assert.equal(rootOf('alone', sessions), 'alone');
    const loop = new Map([['a', { parentSessionId: 'b' }], ['b', { parentSessionId: 'a' }]]);
    assert.deepEqual(['a', 'b'].map((id) => rootOf(id, loop)), ['a', 'a'], 'a loop ends in the same place');
  });
});

describe('runs of actions', () => {
  it('leaves the last three in sight and folds the ones before', () => {
    const run = ['1', '2', '3', '4', '5'].map((id) => act(id));
    const { earlier, shown } = splitRun(run);
    assert.deepEqual([earlier.map((e) => e.id), shown.map((e) => e.id)], [['1', '2'], ['3', '4', '5']]);
  });

  it('does not hide a single action', () => {
    assert.equal(splitRun(['1', '2', '3', '4'].map((id) => act(id))).shown.length, 4);
  });

  it('never folds one that still works', () => {
    const { earlier, shown } = splitRun([act('1', 'background', 0), act('2'), act('3'), act('4'), act('5'), act('6')]);
    assert.deepEqual([earlier.map((e) => e.id), shown.map((e) => e.id)], [['2', '3'], ['1', '4', '5', '6']]);
  });
});

describe('command opened from the chat', () => {
  it('is the same node as in the graph, with the whole command', () => {
    const command = `echo ${'x'.repeat(900)}`;
    const ev = { sessionId: 'feed', timestamp: 5, content: 'Prueba', metadata: { tool: { command, status: 'ok', endedAtMs: 9 } } };
    const node = commandNode(ev, { id: 'feed', radarSessionId: 'claude:s' });
    assert.equal(node.id, `cmd:claude:s::${command}`);
    assert.deepEqual([node.kind, node.running, node.lastActivityMs, node.detail], ['command', false, 9, 'Prueba']);
  });
});
