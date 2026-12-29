import assert from 'node:assert/strict';
import { it } from 'node:test';

import { oldestFirst } from '../frontend/js/radar/radar-model.js';

const names = (images) => oldestFirst(images).map((img) => img.path);

it('puts the latest image on the right, whatever order they come in', () => {
  assert.deepEqual(names([{ path: 'c.png', seenMs: 30 }, { path: 'a.png', seenMs: 10 }, { path: 'b.png', seenMs: 20 }]), ['a.png', 'b.png', 'c.png']);
});

it('shows an image seen twice once, in the place of its last time', () => {
  assert.deepEqual(names([{ path: 'E:/x/a.png', seenMs: 10 }, { path: 'E:/x/b.png', seenMs: 20 }, { path: 'E:\\x\\a.png', seenMs: 30 }]), ['E:/x/b.png', 'E:\\x\\a.png']);
});

it('leaves an image of unknown time among the oldest', () => {
  assert.deepEqual(names([{ path: 'b.png', seenMs: 20 }, { path: 'x.png' }]), ['x.png', 'b.png']);
});
