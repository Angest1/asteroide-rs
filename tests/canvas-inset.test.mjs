import assert from 'node:assert/strict';
import { it } from 'node:test';

globalThis.window ??= {};
globalThis.document ??= { createElement: () => ({}), addEventListener() {}, documentElement: { dataset: {} } };
const { RadarMindMapCanvas } = await import('../frontend/js/radar/radar-mindmap.js');
const { RadarCortex3DCanvas } = await import('../frontend/js/radar/radar-cortex3d.js');
const { AnimatedNodePool, AutoFrame, SmoothCamera } = await import('../frontend/js/radar/radar-anim.js');

const canvas = () => ({ clientWidth: 1400, clientHeight: 800, dispatchEvent() {} });
const nodes = [
  { id: 'ws', kind: 'workspace', label: 'w' },
  { id: 'a', kind: 'session', label: 'a' },
  { id: 'b', kind: 'session', label: 'b' },
  ...Array.from({ length: 9 }, (_, i) => ({ id: `f${i}`, kind: 'file', label: `f${i}` })),
];
const edges = [
  { source: 'ws', target: 'a', kind: 'belongs_to' },
  { source: 'ws', target: 'b', kind: 'belongs_to' },
  ...Array.from({ length: 9 }, (_, i) => ({ source: i % 2 ? 'a' : 'b', target: `f${i}`, kind: 'read' })),
];

/** The view without a page: only what its layout and its frame use. */
function view(Type, extra) {
  const c = canvas();
  return Object.assign(Object.create(Type.prototype), {
    canvas: c,
    nodes,
    edges,
    pool: new AnimatedNodePool(),
    frame: new AutoFrame(c),
    inset: { left: 0, right: 0, bottom: 0 },
    loop: { start() {} },
    reducedMotion: true,
    hasInitialLayout: true,
    version: 0,
    ...extra,
  });
}

/** Edges on screen of what the mind map draws. */
function mindmapEdges(map) {
  const xs = [...map.pool.values()].map((i) => i.tx * map.cam.tzoom + map.cam.tx);
  return [Math.min(...xs) - 104 * map.cam.tzoom, Math.max(...xs) + 104 * map.cam.tzoom];
}

it('frames the mind map in the middle of the room the panels leave', () => {
  const map = view(RadarMindMapCanvas, { cam: new SmoothCamera() });
  for (const inset of [{ left: 440 }, { left: 440, right: 480 }, { left: 0 }]) {
    map.setInset(inset);
    const [from, to] = mindmapEdges(map);
    const end = 1400 - (inset.right || 0);
    assert.ok(from >= inset.left && to <= end, `${from}..${to} inside ${inset.left}..${end}`);
    assert.ok(Math.abs((from + to) / 2 - (inset.left + end) / 2) < 1, 'it is centred');
  }
});

it('leaves the mind map where the user moved it when a panel opens', () => {
  const map = view(RadarMindMapCanvas, { cam: new SmoothCamera() });
  map.setInset({ left: 100 });
  map.frame.set('user');
  const before = map.cam.tx;
  map.setInset({ left: 440 });
  assert.equal(map.cam.tx, before);
});

it('puts the centre of the 3D net in the free room and makes it smaller to fit', () => {
  const net = view(RadarCortex3DCanvas, { shift: { x: 0, y: 0 }, visible: false });
  net.pool.sync(net.compute3DLayout(), true);
  net.frameZoom();
  const wide = net.targetZoom;
  net.setInset({ left: 440, right: 480, bottom: 100 });
  assert.deepEqual(net.shift, { x: -20, y: -50 });
  assert.ok(net.targetZoom < wide);
});

it('starts below the usage card at the top', () => {
  const map = view(RadarMindMapCanvas, { cam: new SmoothCamera() });
  map.setInset({ top: 92 });
  const tops = [...map.pool.values()].map((i) => (i.ty - 44) * map.cam.tzoom + map.cam.ty);
  assert.ok(Math.min(...tops) >= 92, `${Math.min(...tops)}`);
});
