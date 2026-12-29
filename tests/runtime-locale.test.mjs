import assert from 'node:assert/strict';
import { it } from 'node:test';

globalThis.localStorage = { getItem: (key) => (key === 'asteroide.locale' ? 'en' : null), setItem: () => {}, removeItem: () => {} };
globalThis.window = { location: { hash: '', pathname: '/', search: '' }, history: { replaceState: () => {} }, addEventListener: () => {} };
const { initRuntime } = await import('../frontend/js/runtime-bridge.js');
const { getLocalePref, initI18n } = await import('../frontend/js/i18n.js');

it('keeps the language saved in the browser after a reload', async () => {
  globalThis.fetch = async () => { throw new Error('offline'); };
  globalThis.document = { documentElement: {}, querySelectorAll: () => [] };
  await initI18n((await initRuntime()).locale);
  assert.equal(getLocalePref(), 'en');
});
