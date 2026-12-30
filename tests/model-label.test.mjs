import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { modelLabel } from '../frontend/js/format.js';

describe('modelLabel', () => {
  it('names Claude families with their version, without the date suffix', () => {
    assert.equal(modelLabel('claude-opus-5-6'), 'Opus 5.6');
    assert.equal(modelLabel('claude-sonnet-5'), 'Sonnet 5');
    assert.equal(modelLabel('claude-haiku-5-5-20251001'), 'Haiku 5.5');
    assert.equal(modelLabel('claude-3-5-sonnet-20241022'), 'Sonnet 3.5');
    assert.equal(modelLabel('claude-opus-5-6[1m]'), 'Opus 5.6');
  });

  it('names GPT and Gemini ids and drops a provider prefix', () => {
    assert.equal(modelLabel('gpt-5.6-codex'), 'GPT-5.6 Codex');
    assert.equal(modelLabel('gemini-3-pro'), 'Gemini 3 Pro');
    assert.equal(modelLabel('openrouter/deepseek-chat'), 'deepseek-chat');
  });

  it('is empty when there is no real model', () => {
    assert.equal(modelLabel(undefined), '');
    assert.equal(modelLabel(''), '');
    assert.equal(modelLabel('<synthetic>'), '');
  });
});

it('a turn that failed is not shown as a finished one', async () => {
  const { actionKind } = await import('../frontend/js/radar/radar-model.js');
  const kind = (status) => actionKind({ kind: 'turn_completed', status });
  assert.deepEqual(['completed', 'closed', 'interrupted', 'error'].map(kind), ['turn', 'turn', 'interrupted', 'error']);
});
