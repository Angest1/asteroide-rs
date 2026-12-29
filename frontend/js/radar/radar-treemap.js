/**
 * Vista 7: Mapa de Calor de Código — Interactive Codebase Directory Treemap (Canvas 2D).
 * Groups touched files by directory; tile area = total touches (eventCount),
 * color = dominant operation (Read / Edit-Write / Command / Collision),
 * brightness = recency heat. A tile fills the room it has with what happened to it:
 * path, operations, agents and latest actions.
 */
import {
  FPS,
  Flash,
  Tween,
  canvasSize,
  createLoop,
  dirName,
  drawRipple,
  fitCanvas,
  fitMiddle,
  fitText,
  hexToRgba,
  readRadarPalette,
  releaseCanvas,
  roundRectPath,
  wrapText,
} from './radar-anim.js';
import { drawLogo, onLogoReady } from '../brand-logos.js';
import { t as tr } from '../i18n.js';
import { elapsed, providerMeta } from './radar-graph.js';
import { drawIcon, eventAction, nodeAction, nodeOps, toneColor } from './radar-icons.js';
import { ago, fileNodeId, nodeName } from './radar-model.js';

const UI_FONT = '"Segoe UI", system-ui, sans-serif';
const MONO_FONT = '"JetBrains Mono", Consolas, monospace';
/** Id of the group of the commands: no folder can have this name. */
const COMMANDS = '::commands';

const OPS = [
  ['read', 'file', 'read', 'ops.read'],
  ['search', 'search', 'read', 'ops.search'],
  ['edit', 'pencil', 'write', 'ops.edit'],
  ['write', 'file-plus', 'write', 'ops.write'],
  ['delete', 'trash', 'del', 'ops.delete'],
  ['exec', 'terminal', 'exec', 'ops.exec'],
];

export class RadarTreemapCanvas {
  constructor(canvas, { onSelectNode, onHoverNode }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSelectNode = onSelectNode;
    this.onHoverNode = onHoverNode;

    this.snapshot = null;
    this.tiles = [];
    this.groups = [];
    this.hoveredId = null;
    this.selectedId = null;
    this.visible = false;
    this.tween = new Tween(9);
    this.flash = new Flash();
    this.loop = createLoop((now, dt) => this.draw(now, dt), () => this.visible);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.canvas.parentElement || this.canvas);
    onLogoReady(() => this.loop.start());

    this.canvas.addEventListener('pointermove', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const hit = this.hitTest(sx, sy);
      const nextId = hit ? hit.node.id : null;
      if (nextId !== this.hoveredId) {
        this.hoveredId = nextId;
        this.canvas.style.cursor = hit ? 'pointer' : 'default';
        this.loop.start();
      }
      if (hit) {
        this.onHoverNode?.({
          ...hit.node,
          subtitle: `${hit.dir === COMMANDS ? tr('views.commandsGroup') : hit.dir} · ${tr('views.touches', { n: hit.node.eventCount || 1 })} · ${hit.providers.map((p) => providerMeta(p).label).join(', ') || tr('common.agent')}`,
        }, sx, sy);
      } else {
        this.onHoverNode?.(null, 0, 0);
      }
    });

    this.canvas.addEventListener('pointerleave', () => {
      this.hoveredId = null;
      this.onHoverNode?.(null, 0, 0);
      this.loop.start();
    });

    this.canvas.addEventListener('click', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const hit = this.hitTest(e.clientX - rect.left, e.clientY - rect.top);
      if (hit) {
        this.selectedId = hit.node.id;
        this.onSelectNode?.(hit.node);
        this.loop.start();
      }
    });
  }

  resize() {
    if (!fitCanvas(this.canvas, this.ctx)) return;
    this.computeTreemap();
    this.draw(performance.now(), 0);
  }

  setVisible(isVisible) {
    this.visible = isVisible;
    if (isVisible) {
      this.resize();
      this.loop.start();
    } else {
      this.loop.stop();
      releaseCanvas(this.canvas);
    }
  }

  setData(snapshot) {
    this.snapshot = snapshot;
    if (!this.visible) return;
    fitCanvas(this.canvas, this.ctx);
    this.computeTreemap();
    this.flash.update(this.tiles.map((t) => [t.node.id, `${t.node.eventCount}:${t.node.lastActivityMs}`]));
    this.loop.start();
  }

  hitTest(sx, sy) {
    for (let i = this.tiles.length - 1; i >= 0; i -= 1) {
      const t = this.tiles[i];
      if (sx >= t.x && sx <= t.x + t.w && sy >= t.y && sy <= t.y + t.h) return t;
    }
    return null;
  }

  computeTreemap() {
    this.tiles = [];
    this.groups = [];
    const rect = canvasSize(this.canvas);
    if (!rect.width || !rect.height || !this.snapshot) return;

    const leaves = (this.snapshot.nodes || []).filter((n) => n.kind === 'file' || n.kind === 'command');
    if (!leaves.length) return;

    this.ops = nodeOps(this.snapshot.edges);
    const sessById = new Map((this.snapshot.sessions || []).map((s) => [`sess:${s.sessionId}`, s]));
    const agentsByNode = new Map();
    const weightsByNode = new Map();
    for (const e of this.snapshot.edges || []) {
      const s = sessById.get(e.source);
      if (!s) continue;
      if (!agentsByNode.has(e.target)) {
        agentsByNode.set(e.target, new Map());
        weightsByNode.set(e.target, new Map());
      }
      agentsByNode.get(e.target).set(e.source, s);
      const weights = weightsByNode.get(e.target);
      weights.set(e.kind, (weights.get(e.kind) || 0) + (e.weight || 1));
    }

    const eventsByNode = new Map();
    for (const ev of this.snapshot.recentEvents || []) {
      if (ev.kind === 'phase_changed') continue;
      const id = ev.targetPath ? fileNodeId(ev.targetPath) : ev.commandSummary ? `cmd:${ev.sessionId}::${ev.commandSummary}` : null;
      if (!id) continue;
      if (!eventsByNode.has(id)) eventsByNode.set(id, []);
      eventsByNode.get(id).push(ev);
    }

    // Group by directory (or Terminal for commands)
    const dirMap = new Map();
    for (const n of leaves) {
      const dir = n.kind === 'command' ? COMMANDS : dirName(n.fullPath || n.label);
      if (!dirMap.has(dir)) dirMap.set(dir, { dir, weight: 0, items: [] });
      const entry = dirMap.get(dir);
      const w = Math.max(1, n.eventCount || 1);
      const agents = [...(agentsByNode.get(n.id)?.values() || [])];
      entry.weight += w;
      entry.items.push({
        node: n,
        dir,
        weight: w,
        agents,
        providers: [...new Set(agents.map((s) => s.provider))],
        weights: weightsByNode.get(n.id) || new Map(),
        events: (eventsByNode.get(n.id) || []).slice(0, 12),
      });
    }

    const dirGroups = [...dirMap.values()].sort((a, b) => b.weight - a.weight || a.dir.localeCompare(b.dir));
    const pad = 16;
    const groupRects = layoutSliceDice(dirGroups, pad, pad + 18, rect.width - pad * 2, rect.height - pad * 2 - 18, 8);

    for (const g of groupRects) {
      this.groups.push(g);
      const innerY = g.y + 28;
      const innerH = Math.max(10, g.h - 33);
      const innerW = Math.max(10, g.w - 10);
      const sortedItems = [...g.item.items].sort((a, b) => (b.node.collision ? 1 : 0) - (a.node.collision ? 1 : 0) || b.weight - a.weight);
      const childRects = layoutSliceDice(sortedItems, g.x + 5, innerY, innerW, innerH, 5);
      for (const c of childRects) this.tiles.push({ x: c.x, y: c.y, w: c.w, h: c.h, ...c.item });
    }
  }

  draw(now, dt) {
    const ctx = this.ctx;
    const rect = canvasSize(this.canvas);
    if (!rect.width || !rect.height) return;
    const pal = readRadarPalette();

    ctx.clearRect(0, 0, rect.width, rect.height);

    ctx.fillStyle = pal.muted;
    ctx.font = `600 11.5px ${UI_FONT}`;
    ctx.textAlign = 'left';
    const touches = this.tiles.reduce((sum, t) => sum + t.weight, 0);
    ctx.fillText(fitText(ctx, tr('views.treemapSummary', { tiles: this.tiles.length, folders: this.groups.length, touches }), rect.width - 32), 16, 22);

    if (!this.tiles.length) {
      if (this.snapshot?.sessions?.length || this.snapshot?.nodes?.length) {
        ctx.font = `500 13px ${UI_FONT}`;
        ctx.textAlign = 'center';
        ctx.fillText(tr('views.treemapEmpty'), rect.width / 2, rect.height / 2);
      }
      return FPS.idle;
    }

    this.tween.begin(dt);
    const place = (key, r) => this.tween.to(key, { x: r.x, y: r.y, w: r.w, h: r.h, a: 1 }, { x: r.x + r.w * 0.1, y: r.y + r.h * 0.1, w: r.w * 0.8, h: r.h * 0.8, a: 0 });

    // 1. Directory containers
    for (const g of this.groups) {
      const at = place(`g:${g.item.dir}`, g);
      const commands = g.item.dir === COMMANDS;
      ctx.save();
      ctx.globalAlpha = at.a;
      roundRectPath(ctx, at.x, at.y, at.w, at.h, 10);
      ctx.fillStyle = hexToRgba(pal.surfaceRaised, 0.82);
      ctx.fill();
      ctx.strokeStyle = pal.border;
      ctx.lineWidth = 1;
      ctx.stroke();

      if (at.w > 44) {
        drawIcon(ctx, commands ? 'terminal' : 'folder', at.x + 15, at.y + 15, 14, commands ? pal.exec : pal.accent);
        ctx.textAlign = 'left';
        ctx.fillStyle = pal.text;
        ctx.font = `700 11.5px ${MONO_FONT}`;
        const count = `${g.item.items.length} · ×${g.item.weight}`;
        ctx.fillStyle = pal.muted;
        const countW = at.w > 220 ? ctx.measureText(count).width : 0;
        if (countW) ctx.fillText(count, at.x + at.w - countW - 9, at.y + 19);
        ctx.fillStyle = pal.text;
        ctx.fillText(fitMiddle(ctx, commands ? tr('views.commandsGroup') : g.item.dir, at.w - 36 - countW - (countW ? 14 : 0)), at.x + 27, at.y + 19);
      }
      ctx.restore();
    }

    // 2. File / command heat tiles
    for (const t of this.tiles) {
      const at = place(`t:${t.node.id}`, t);
      this.drawTile(ctx, t, at, pal);
    }
    this.tween.end();
    if (this.tween.moving || this.flash.active(performance.now())) return FPS.live;
    // A running call shows its elapsed time, which changes once a second.
    return this.tiles.some((t) => t.node.running) ? FPS.tick : FPS.idle;
  }

  drawTile(ctx, t, at, pal) {
    const n = t.node;
    const isCmd = n.kind === 'command';
    const isSel = n.id === this.selectedId || n.id === this.hoveredId;
    const background = isCmd && n.subtitle === 'background';
    const action = nodeAction({ ...n, background }, this.ops.get(n.id));
    const color = n.collision || n.subtitle === 'error' ? pal.del : toneColor(action.tone, pal);
    const fillAlpha = 0.08 + Math.min(0.16, (n.heat || 0.25) * 0.16);

    ctx.save();
    ctx.globalAlpha = at.a;
    const age = this.flash.age(n.id, performance.now());
    if (age !== null) drawRipple(ctx, at.x, at.y, at.w, at.h, 8, color, age);
    roundRectPath(ctx, at.x, at.y, at.w, at.h, 8);
    ctx.fillStyle = pal.surface;
    ctx.fill();
    ctx.fillStyle = hexToRgba(color, fillAlpha);
    ctx.fill();
    ctx.lineWidth = isSel ? 2.2 : n.collision ? 1.8 : 1;
    ctx.strokeStyle = isSel ? pal.text : hexToRgba(color, 0.75);
    ctx.stroke();

    if (at.w < 22 || at.h < 18) {
      ctx.restore();
      return;
    }
    ctx.beginPath();
    ctx.rect(at.x + 3, at.y + 1, at.w - 6, at.h - 2);
    ctx.clip();

    if (at.w < 64) {
      drawIcon(ctx, action.icon, at.x + at.w / 2, at.y + at.h / 2, Math.min(16, at.w - 8), color);
      ctx.restore();
      return;
    }

    const x = at.x + 9;
    const room = at.w - 18;
    const bottom = at.y + at.h - 6;
    let y = at.y + 7;
    const fits = (height) => y + height <= bottom;
    const name = nodeName(n);

    // Name with its icon, on as many lines as needed.
    drawIcon(ctx, action.icon, x + 7, Math.min(y + 8, at.y + at.h / 2), 14, color);
    ctx.textAlign = 'left';
    ctx.fillStyle = pal.text;
    ctx.font = `600 12px ${MONO_FONT}`;
    const maxLines = isCmd ? Math.max(1, Math.min(6, Math.floor((at.h - 60) / 16))) : at.h >= 70 ? 2 : 1;
    const lines = wrapText(ctx, name, room - 20, maxLines);
    for (const line of lines) {
      ctx.fillText(line, x + 20, Math.min(y + 12, at.y + at.h / 2 + 4));
      y += 16;
    }
    y += 4;

    ctx.font = `500 11px ${UI_FONT}`;
    if (fits(13)) {
      ctx.fillStyle = color;
      const state = n.collision ? tr('leaf.collision') : n.running ? tr('views.runningFor', { time: elapsed(Date.now() - n.lastActivityMs) }) : ago(n.lastActivityMs);
      ctx.fillText(fitText(ctx, `×${n.eventCount || 1} · ${state}`, room), x, y + 10);
      y += 17;
    }

    if (!isCmd && n.fullPath && fits(14)) {
      ctx.fillStyle = pal.muted;
      ctx.font = `500 10.5px ${MONO_FONT}`;
      for (const line of wrapText(ctx, n.fullPath, room, at.h >= 170 ? 2 : 1)) {
        if (!fits(13)) break;
        ctx.fillText(line, x, y + 10);
        y += 14;
      }
      y += 4;
    }

    // Operations with their icons
    if (fits(20)) {
      let px = x;
      for (const [kind, icon, tone, plural] of OPS) {
        const count = t.weights.get(kind);
        if (!count) continue;
        ctx.font = `700 11px ${MONO_FONT}`;
        const label = room > 300 ? `${count} ${tr(plural)}` : String(count);
        const w = ctx.measureText(label).width + 26;
        if (px + w > x + room) break;
        roundRectPath(ctx, px, y, w, 19, 6);
        ctx.fillStyle = hexToRgba(toneColor(tone, pal), 0.14);
        ctx.fill();
        drawIcon(ctx, icon, px + 11, y + 9.5, 11, toneColor(tone, pal));
        ctx.fillStyle = pal.text;
        ctx.fillText(label, px + 20, y + 13.5);
        px += w + 5;
      }
      if (px > x) y += 26;
    }

    // Agents that touched it
    const rows = at.h >= 200 ? 4 : at.h >= 130 ? 2 : 1;
    for (const agent of t.agents.slice(0, rows)) {
      if (!fits(17)) break;
      drawLogo(ctx, agent.provider, x + 7, y + 8, 13, pal.text);
      ctx.fillStyle = pal.text;
      ctx.font = `500 11px ${UI_FONT}`;
      ctx.fillText(fitText(ctx, agent.title || providerMeta(agent.provider).label, room - 20), x + 19, y + 12);
      y += 18;
    }
    if (t.agents.length > rows && fits(15)) {
      ctx.fillStyle = pal.muted;
      ctx.fillText(tr('views.andMore', { count: t.agents.length - rows }), x + 19, y + 10);
      y += 16;
    }

    // Latest actions on it
    if (t.events.length > 0 && at.w >= 150 && fits(52)) {
      y += 4;
      ctx.strokeStyle = hexToRgba(pal.border, 0.9);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + room, y);
      ctx.stroke();
      y += 6;
      ctx.fillStyle = pal.muted;
      ctx.font = `700 11px ${UI_FONT}`;
      ctx.fillText(tr('views.recentActivity'), x, y + 10);
      y += 18;
      for (const ev of t.events) {
        if (!fits(17)) break;
        const done = eventAction(ev);
        drawIcon(ctx, done.icon, x + 6, y + 7, 12, toneColor(done.tone, pal));
        ctx.fillStyle = pal.muted;
        ctx.font = `500 11px ${UI_FONT}`;
        const when = ago(ev.timestampMs);
        const whenW = ctx.measureText(when).width;
        ctx.fillText(when, x + room - whenW, y + 11);
        ctx.fillStyle = pal.text;
        const took = ev.endedAtMs && ev.endedAtMs - ev.timestampMs >= 1000 ? ` · ${tr('common.took', { time: elapsed(ev.endedAtMs - ev.timestampMs) })}` : '';
        ctx.fillText(fitText(ctx, `${done.label} · ${providerMeta(ev.provider).label}${took}`, room - whenW - 26), x + 17, y + 11);
        y += 18;
      }
    }
    ctx.restore();
  }
}

/** Recursive binary split treemap (keeps aspect ratios balanced and readable). */
function layoutSliceDice(items, x, y, w, h, gap) {
  if (!items.length || w <= 2 || h <= 2) return [];
  if (items.length === 1) {
    return [{ x, y, w, h, item: items[0] }];
  }
  const total = items.reduce((s, it) => s + it.weight, 0) || 1;
  let acc = 0;
  let splitIdx = 1;
  for (let i = 0; i < items.length - 1; i += 1) {
    acc += items[i].weight;
    splitIdx = i + 1;
    if (acc >= total * 0.45) break;
  }
  const left = items.slice(0, splitIdx);
  const right = items.slice(splitIdx);
  const ratio = left.reduce((s, it) => s + it.weight, 0) / total;

  if (w >= h) {
    const lw = Math.max(4, (w - gap) * ratio);
    const rw = Math.max(4, w - gap - lw);
    return [
      ...layoutSliceDice(left, x, y, lw, h, gap),
      ...layoutSliceDice(right, x + lw + gap, y, rw, h, gap),
    ];
  }
  const lh = Math.max(4, (h - gap) * ratio);
  const rh = Math.max(4, h - gap - lh);
  return [
    ...layoutSliceDice(left, x, y, w, lh, gap),
    ...layoutSliceDice(right, x, y + lh + gap, w, rh, gap),
  ];
}
