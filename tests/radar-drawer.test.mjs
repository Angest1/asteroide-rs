import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

/** A node that takes any call: this test only looks at what the controller asks of the shell. */
const node = () => new Proxy(function stub() {}, {
  get: (target, key) => (key === Symbol.toPrimitive ? () => '' : key === Symbol.iterator ? function* none() {} : target[key] ?? node()),
  set: () => true,
  apply: () => node(),
});
globalThis.localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
globalThis.window ??= { innerWidth: 1440, matchMedia: () => ({ matches: false, addEventListener: () => {} }), addEventListener: () => {}, location: { hash: '', search: '', href: 'http://127.0.0.1/' } };
globalThis.document ??= {
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: node,
  createElementNS: node,
  createTextNode: node,
  addEventListener: () => {},
  documentElement: { dataset: {} },
};
globalThis.document.importNode ??= node;
globalThis.DOMParser ??= class { parseFromString() { return node(); } };
globalThis.fetch = async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({}), text: async () => '{}' });
const { initRadarMode, setRadarViewMode } = await import('../frontend/js/radar/radar-view.js');
const { RadarRightDrawer } = await import('../frontend/js/radar/radar-right-drawer.js');

describe('right panel of the radar', () => {
  it('closes when the view changes and stays when the same view is chosen again', () => {
    const calls = [];
    initRadarMode({ onRightDrawerOpen: (open) => calls.push(open) });
    setRadarViewMode('graph');
    assert.deepEqual(calls, [], 'the view it starts with is no change');
    for (const view of ['code', 'feed', 'telemetry', 'coupling', 'graph']) {
      setRadarViewMode(view);
      setRadarViewMode(view);
    }
    assert.deepEqual(calls, [false, false, false, false, false]);
  });

  it('lets go of the selection once, whether it closes itself or the shell hides it', () => {
    for (const how of ['close', 'hidden']) {
      let released = 0;
      const drawer = new RadarRightDrawer(node(), {
        onClose: () => { released += 1; },
        // The shell answers a close of the drawer with the news that it is hidden.
        onShowDrawer: (open) => { if (!open) drawer.hidden(); },
      });
      drawer[how]();
      assert.equal(released, 0, `${how}: nothing was open`);
      drawer.openNode({ id: 'sess:a', kind: 'session', label: 'A' });
      drawer[how]();
      drawer[how]();
      assert.deepEqual([released, drawer.isOpen], [1, false], how);
    }
  });

  it('is built once for each thing opened, whatever news the radar sends', () => {
    const news = () => ({ sessions: [{ id: 'a', active: true, title: 'A' }], nodes: [], edges: [] });
    for (const kind of ['session', 'workspace', 'command']) {
      const drawer = new RadarRightDrawer(node());
      let built = 0;
      drawer.body = { replaceChildren: () => { built += 1; } };
      drawer.setSnapshot(news());
      drawer.openNode({ id: 'sess:a', kind, label: 'A', workspacePath: 'E:/a' });
      for (let i = 0; i < 5; i += 1) drawer.setSnapshot(news());
      assert.equal(built, 1, kind);
      drawer.openNode({ id: 'other', kind, label: 'B', workspacePath: 'E:/b' });
      assert.equal(built, 2, `${kind}: another thing starts a new body`);
    }
  });
});
