import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { resolve } from 'node:path';

import { pickFit } from '../frontend/js/radar/radar-header.js';
import { bindSummaryDetail } from '../frontend/js/radar/radar-summary.js';

const read = (path) => readFileSync(resolve(import.meta.dirname, '..', path), 'utf8');
const html = read('frontend/index.html');

describe('what fits in the header', () => {
  const widths = [2300, 2000, 1800, 1340, 830];

  it('takes the roomiest step that fits and the last one when none does', () => {
    assert.deepEqual([2300, 2299, 1800, 1380, 960, 700].map((room) => pickFit(widths, room)), [0, 1, 2, 3, 4, 4]);
  });

  it('does not go back and forth when a figure changes by a few pixels', () => {
    assert.equal(pickFit(widths, 1345, 4), 4, 'five pixels to spare are not enough to unfold');
    assert.equal(pickFit(widths, 1364, 4), 3, 'with real room it unfolds');
    assert.equal(pickFit(widths, 1345, 3), 3, 'and what already fits stays');
  });
});

describe('detail of a figure', () => {
  const zIndex = (css, selector) => Number(new RegExp(`(?:^|\\n)${selector.replaceAll('.', '\\.')} \\{[^}]*?z-index: (\\d+)`).exec(read(css).replaceAll('\r', ''))[1]);

  it('is out of the bar, so opening it does not change what fits', () => {
    const saved = { document: globalThis.document, window: globalThis.window, MutationObserver: globalThis.MutationObserver };
    const inBody = [];
    const inBar = [];
    const node = () => ({ setAttribute() {}, addEventListener() {}, classList: { toggle() {} }, style: {} });
    globalThis.document = { createElement: node, body: { append: (el) => inBody.push(el.id) } };
    globalThis.window = { addEventListener() {} };
    globalThis.MutationObserver = class { observe() {} };
    try {
      const add = (el) => inBar.push(el.id);
      bindSummaryDetail({ after: add, before: add, append: add, querySelectorAll: () => [] });
    } finally {
      Object.assign(globalThis, saved);
    }
    assert.deepEqual({ inBody, inBar }, { inBody: ['radar-kpi-pop'], inBar: [] });
  });

  it('is seen over the control panel', () => {
    assert.ok(zIndex('frontend/styles/radar-summary.css', '.radar-kpi-pop') > zIndex('frontend/styles/layout.css', '.drawer.drawer-overlay'));
  });
});

describe('header markup', () => {
  it('keeps the room of the filters in every view, so the names of the figures do not come and go', () => {
    const css = ['radar-summary', 'radar-feed'].map((name) => read(`frontend/styles/${name}.css`)).join('\n');
    const gone = [...css.matchAll(/([^{}]*data-view="(?:code|feed)"[^{}]*)\{([^}]*)\}/g)]
      .filter(([, selector, body]) => /radar-(?:filters|filter-bar|window-group|kpi)/.test(selector) && /display:\s*none/.test(body))
      .map(([, selector]) => selector.trim().split('\n').pop());
    // At the last step the filters are in a menu, out of the measure.
    assert.deepEqual(gone.filter((selector) => !selector.includes('data-fit="4"')), []);
  });

  it('keeps the 12 figures, each with a name and an icon of its own', () => {
    const labels = [...html.matchAll(/class="radar-kpi-label" data-icon="([^"]+)" data-i18n="(kpi\.[^"]+)"/g)];
    assert.equal(labels.length, 12);
    for (const group of [1, 2]) assert.equal(new Set(labels.map((m) => m[group])).size, 12);
  });

  it('asks the window only for actions that the app accepts', () => {
    const rust = read('crates/asteroide-desktop/src/ipc_commands.rs');
    const variants = /enum WindowAction \{([^}]*)\}/.exec(rust)[1].replace(/\/\/.*$/gm, '').match(/\w+/g)
      .map((name) => name.replace(/(?!^)([A-Z])/g, '_$1').toLowerCase());
    const buttons = [...html.matchAll(/data-window-action="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(buttons, ['minimize', 'toggle_maximize', 'close']);
    assert.deepEqual([...buttons, 'state'].filter((action) => !variants.includes(action)), []);
  });

  it('can move the window while it has no system title bar', () => {
    const [main] = JSON.parse(read('crates/asteroide-desktop/tauri.conf.json')).app.windows;
    const { permissions } = JSON.parse(read('crates/asteroide-desktop/capabilities/default.json'));
    assert.equal(main.decorations, false);
    assert.ok(permissions.includes('core:window:allow-start-dragging'));
    assert.match(html, /<header class="radar-topbar"[^>]*data-tauri-drag-region/);
  });
});
