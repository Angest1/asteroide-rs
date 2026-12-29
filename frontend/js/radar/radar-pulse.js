/**
 * Vista 9: Pulso Cognitivo — Live Activity Waveform & Phase Transition State Graph (Canvas 2D, 60 FPS).
 * Top half: Smooth stacked cubic-spline waveform showing activity rhythm over time
 *           split by Read/Explore, Edit/Write, Commands, and Thinking/Planning.
 * Bottom half: Cognitive State Machine (Markov flow) showing real transitions between
 *              THINKING -> EXPLORING -> PLANNING -> EDITING -> RUNNING -> REVIEWING
 *              with weighted arcs and live active-agent pulses.
 * The wave glides to each update and every new event rises from it with its own icon.
 */
import {
  Tween,
  canvasSize,
  FPS,
  createLoop,
  fitCanvas,
  hexToRgba,
  phaseColor,
  readRadarPalette,
  releaseCanvas,
  roundRectPath,
} from './radar-anim.js';
import { t as tr } from '../i18n.js';
import { phaseLabel } from './radar-graph.js';
import { drawIcon, eventAction, phaseIcon, toneColor } from './radar-icons.js';

const COGNITIVE_STATES = [
  'thinking',
  'exploring',
  'planning',
  'editing',
  'running_command',
  'reviewing',
];

const BUCKETS = 24;
const RIPPLE_MS = 2400;
const UI_FONT = '"Segoe UI", system-ui, sans-serif';
const MONO_FONT = '"JetBrains Mono", Consolas, monospace';

const LAYERS = [
  { key: 'read', color: 'read', icon: 'file' },
  { key: 'write', color: 'write', icon: 'pencil' },
  { key: 'exec', color: 'exec', icon: 'terminal' },
  { key: 'think', color: 'think', icon: 'brain' },
];

const LAYER_LABEL = { read: 'operation.read', write: 'operation.edit', exec: 'operation.exec', think: 'operation.other' };

function layerOf(ev) {
  if (ev.fileAction === 'edit' || ev.fileAction === 'write' || ev.fileAction === 'delete' || ev.phase === 'editing') return 'write';
  if (ev.commandSummary || ev.phase === 'running_command') return 'exec';
  if (ev.phase === 'thinking' || ev.phase === 'planning') return 'think';
  return 'read';
}

const eventKey = (ev) => `${ev.sessionId}|${ev.timestampMs}|${ev.callId || ev.targetPath || ev.commandSummary || ev.toolName || ev.kind}`;

export class RadarPulseCanvas {
  constructor(canvas, { onHoverNode }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onHoverNode = onHoverNode;

    this.snapshot = null;
    this.visible = false;
    this.data = null;
    this.ripples = [];
    this.known = null;
    this.tween = new Tween(12);
    this.loop = createLoop((now, dt) => this.draw(now, dt), () => this.visible);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.canvas.parentElement || this.canvas);
  }

  resize() {
    if (!fitCanvas(this.canvas, this.ctx)) return;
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
    this.data = this.summarize(snapshot);
    fitCanvas(this.canvas, this.ctx);
    this.loop.start();
  }

  summarize(snapshot) {
    const events = (snapshot?.recentEvents || []).filter((ev) => ev.kind !== 'phase_changed');
    const now = snapshot?.generatedAtMs || Date.now();
    const minTs = events.reduce((acc, ev) => Math.min(acc, ev.timestampMs), now - 120_000);
    const span = Math.max(60_000, now - minTs);
    const start = now - span;
    const bucketOf = (ts) => Math.min(BUCKETS - 1, Math.max(0, Math.floor(((ts - start) / span) * BUCKETS)));

    const series = Object.fromEntries(LAYERS.map((l) => [l.key, new Array(BUCKETS).fill(0)]));
    const totals = Object.fromEntries(LAYERS.map((l) => [l.key, 0]));
    for (const ev of events) {
      const layer = layerOf(ev);
      series[layer][bucketOf(ev.timestampMs)] += 1;
      totals[layer] += 1;
    }
    const max = Math.max(2, ...Array.from({ length: BUCKETS }, (_, i) => LAYERS.reduce((sum, l) => sum + series[l.key][i], 0)));

    // Events seen for the first time rise from the wave.
    if (this.known) {
      const born = performance.now();
      events.filter((ev) => !this.known.has(eventKey(ev))).slice(0, 8).forEach((ev, i) => {
        this.ripples.push({ at: born + i * 130, bucket: bucketOf(ev.timestampMs), layer: layerOf(ev), action: eventAction(ev) });
      });
    }
    this.known = new Set(events.map(eventKey));

    return { series, totals, max, spanMs: span };
  }

  draw(now, dt) {
    const ctx = this.ctx;
    const rect = canvasSize(this.canvas);
    if (!rect.width || !rect.height) return FPS.idle;
    const pal = readRadarPalette();

    ctx.clearRect(0, 0, rect.width, rect.height);
    this.tween.begin(dt);

    const splitY = Math.round(rect.height * 0.48);
    this.drawWaveform(ctx, 18, 16, rect.width - 36, splitY - 24, pal, now);
    const hasTransitions = this.drawStateGraph(ctx, 18, splitY + 8, rect.width - 36, rect.height - splitY - 22, pal, now);
    this.tween.end();
    return (this.tween.moving || this.ripples.length > 0 || (hasTransitions && !this.tween.still)) ? FPS.live : FPS.idle;
  }

  drawCard(ctx, x, y, w, h, pal) {
    roundRectPath(ctx, x, y, w, h, 12);
    ctx.fillStyle = hexToRgba(pal.surface, 0.86);
    ctx.fill();
    ctx.strokeStyle = pal.border;
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  drawWaveform(ctx, x, y, w, h, pal, now) {
    this.drawCard(ctx, x, y, w, h, pal);

    drawIcon(ctx, 'activity', x + 19, y + 15, 14, pal.accent);
    ctx.fillStyle = pal.text;
    ctx.font = `700 12px ${UI_FONT}`;
    ctx.textAlign = 'left';
    if (w >= 640) ctx.fillText(tr('views.pulseTitle'), x + 31, y + 19);

    // Legend with the total of each kind, from the right edge.
    let lx = x + w - 14;
    ctx.font = `600 11px ${UI_FONT}`;
    for (let i = LAYERS.length - 1; i >= 0; i -= 1) {
      const l = LAYERS[i];
      const text = `${tr(LAYER_LABEL[l.key])} ${this.data?.totals[l.key] ?? 0}`;
      const tw = ctx.measureText(text).width;
      ctx.textAlign = 'left';
      ctx.fillStyle = pal.text;
      ctx.fillText(text, lx - tw, y + 19);
      drawIcon(ctx, l.icon, lx - tw - 10, y + 15, 12, pal[l.color]);
      lx -= tw + 32;
    }

    const chartX = x + 34;
    const chartY = y + 34;
    const chartW = w - 50;
    const chartH = Math.max(40, h - 56);
    const stepX = chartW / (BUCKETS - 1);
    const max = this.tween.to('max', { v: this.data?.max || 2 }).v;

    // Horizontal grid lines with their value
    ctx.strokeStyle = hexToRgba(pal.border, 0.55);
    ctx.lineWidth = 1;
    ctx.fillStyle = pal.muted;
    ctx.font = `500 10.5px ${MONO_FONT}`;
    ctx.textAlign = 'right';
    for (let g = 0; g <= 3; g += 1) {
      const gy = chartY + (g / 3) * chartH;
      ctx.beginPath();
      ctx.moveTo(chartX, gy);
      ctx.lineTo(chartX + chartW, gy);
      ctx.stroke();
      ctx.fillText(String(Math.round(max * (1 - g / 3))), chartX - 6, gy + 4);
    }
    const spanMin = Math.max(1, Math.round((this.data?.spanMs || 120_000) / 60_000));
    ctx.textAlign = 'left';
    ctx.fillText(tr('common.ago', { time: spanMin >= 120 ? `${Math.round(spanMin / 60)} h` : `${spanMin} min` }), chartX, chartY + chartH + 15);
    ctx.textAlign = 'right';
    ctx.fillText(tr('common.now'), chartX + chartW, chartY + chartH + 15);

    // Stacked smooth curves
    const accBase = new Array(BUCKETS).fill(0);
    const tops = {};
    for (const layer of LAYERS) {
      const top = [];
      const bottom = [];
      for (let i = 0; i < BUCKETS; i += 1) {
        const value = this.tween.to(`${layer.key}:${i}`, { v: this.data?.series[layer.key][i] || 0 }, { v: 0 }).v;
        const px = chartX + i * stepX;
        bottom.push({ x: px, y: chartY + chartH - (accBase[i] / max) * chartH });
        accBase[i] += value;
        top.push({ x: px, y: chartY + chartH - (accBase[i] / max) * chartH });
      }
      tops[layer.key] = top;
      const color = pal[layer.color];
      const curve = (points) => {
        for (let i = 1; i < points.length; i += 1) {
          const mx = (points[i - 1].x + points[i].x) / 2;
          ctx.bezierCurveTo(mx, points[i - 1].y, mx, points[i].y, points[i].x, points[i].y);
        }
      };

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(top[0].x, top[0].y);
      curve(top);
      const back = [...bottom].reverse();
      ctx.lineTo(back[0].x, back[0].y);
      curve(back);
      ctx.closePath();
      ctx.fillStyle = hexToRgba(color, 0.32);
      ctx.fill();

      ctx.beginPath();
      ctx.moveTo(top[0].x, top[0].y);
      curve(top);
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.6;
      ctx.stroke();
      ctx.restore();
    }

    if (this.tween.still) return;
    const last = tops.think[BUCKETS - 1];

    // A heartbeat at "now".
    const beat = (now / 1100) % 1;
    ctx.beginPath();
    ctx.arc(last.x, last.y, 3.5 + beat * 11, 0, Math.PI * 2);
    ctx.strokeStyle = hexToRgba(pal.accent, (1 - beat) * 0.8);
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(last.x, last.y, 3.5, 0, Math.PI * 2);
    ctx.fillStyle = pal.accent;
    ctx.fill();

    this.ripples = this.ripples.filter((r) => now - r.at < RIPPLE_MS);
    for (const r of this.ripples) {
      const t = (now - r.at) / RIPPLE_MS;
      if (t < 0) continue;
      const point = tops[r.layer][r.bucket];
      const color = toneColor(r.action.tone, pal);
      const ease = 1 - (1 - t) ** 3;
      ctx.save();
      ctx.globalAlpha = 1 - t;
      ctx.beginPath();
      ctx.arc(point.x, point.y, 4 + ease * 28, 0, Math.PI * 2);
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.stroke();
      const iy = Math.max(chartY + 9, point.y - 12 - ease * 34);
      ctx.beginPath();
      ctx.arc(point.x, iy, 11, 0, Math.PI * 2);
      ctx.fillStyle = pal.surfaceRaised;
      ctx.fill();
      ctx.lineWidth = 1.2;
      ctx.stroke();
      drawIcon(ctx, r.action.icon, point.x, iy, 13, color);
      ctx.restore();
    }
  }

  drawStateGraph(ctx, x, y, w, h, pal, now) {
    this.drawCard(ctx, x, y, w, h, pal);

    drawIcon(ctx, 'layers', x + 19, y + 15, 14, pal.accent);
    ctx.fillStyle = pal.text;
    ctx.font = `700 12px ${UI_FONT}`;
    ctx.textAlign = 'left';
    ctx.fillText(tr('views.phaseChanges'), x + 31, y + 19);

    const sessions = this.snapshot?.sessions || [];
    const events = this.snapshot?.recentEvents || [];
    const phaseCounts = this.snapshot?.stats?.phaseCounts || {};

    // Count observed transitions per session chronologically
    const bySession = new Map();
    for (const ev of events) {
      if (!bySession.has(ev.sessionId)) bySession.set(ev.sessionId, []);
      bySession.get(ev.sessionId).push(ev);
    }
    const transitions = new Map();
    for (const list of bySession.values()) {
      list.sort((a, b) => a.timestampMs - b.timestampMs);
      for (let i = 1; i < list.length; i += 1) {
        const from = list[i - 1].phase;
        const to = list[i].phase;
        if (from === to) continue;
        if (!COGNITIVE_STATES.includes(from) || !COGNITIVE_STATES.includes(to)) continue;
        const k = `${from}|${to}`;
        transitions.set(k, (transitions.get(k) || 0) + 1);
      }
    }

    const activeInPhase = new Map();
    for (const s of sessions) {
      if (s.active) activeInPhase.set(s.phase, (activeInPhase.get(s.phase) || 0) + 1);
    }

    // Position the 6 cognitive states cleanly across a horizontal arc
    const narrow = w < 560;
    const padX = narrow ? 44 : 76;
    const usableW = w - padX * 2;
    const spacing = usableW / (COGNITIVE_STATES.length - 1);
    const maxR = Math.min(36, spacing * 0.62, h * 0.16);
    // Close together, the states alternate between two rows.
    const shift = narrow ? Math.max(12, h * 0.17) : 12;
    const cy = y + h * (narrow ? 0.5 : 0.54);
    const statePos = new Map();
    COGNITIVE_STATES.forEach((st, idx) => {
      const frac = idx / (COGNITIVE_STATES.length - 1);
      const sx = x + padX + frac * usableW;
      const sy = cy + (idx % 2 === 0 ? -shift : shift);
      statePos.set(st, { x: sx, y: sy, idx });
    });

    const maxTrans = Math.max(1, ...transitions.values());
    const pulse = 0.5; // A steady halo: it does not beat without news.

    // 1. Draw weighted transition arcs
    for (const [key, count] of transitions.entries()) {
      const [from, to] = key.split('|');
      const a = statePos.get(from);
      const b = statePos.get(to);
      if (!a || !b) continue;
      const forward = b.idx > a.idx;
      const dist = Math.abs(b.x - a.x);
      const arch = Math.min(82, 24 + dist * 0.22) * (forward ? -1 : 1);
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2 + arch;
      const col = phaseColor(to, pal);
      const shown = this.tween.to(`t:${key}`, { r: count / maxTrans, grow: 1 }, { r: 0, grow: 0 });

      ctx.save();
      ctx.beginPath();
      // A new transition draws itself from its origin.
      const grow = shown.grow;
      ctx.moveTo(a.x, a.y);
      ctx.quadraticCurveTo(a.x + (mx - a.x) * grow, a.y + (my - a.y) * grow,
        (1 - grow) ** 2 * a.x + 2 * (1 - grow) * grow * mx + grow ** 2 * b.x,
        (1 - grow) ** 2 * a.y + 2 * (1 - grow) * grow * my + grow ** 2 * b.y);
      ctx.strokeStyle = col;
      ctx.globalAlpha = 0.28 + shown.r * 0.58;
      ctx.lineWidth = 1.2 + shown.r * 3.2;
      ctx.stroke();

      if (!this.tween.still) {
        const t = ((now / 1500) + a.idx * 0.17) % 1;
        const u = 1 - t;
        const px = u * u * a.x + 2 * u * t * mx + t * t * b.x;
        const py = u * u * a.y + 2 * u * t * my + t * t * b.y;
        ctx.globalAlpha = 0.9;
        ctx.fillStyle = col;
        ctx.beginPath();
        ctx.arc(px, py, 3, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // 2. Draw cognitive state nodes
    const maxEvents = Math.max(1, ...COGNITIVE_STATES.map((st) => phaseCounts[st] || 0));
    for (const st of COGNITIVE_STATES) {
      const p = statePos.get(st);
      const col = phaseColor(st, pal);
      const evCount = phaseCounts[st] || 0;
      const activeCount = activeInPhase.get(st) || 0;
      const node = this.tween.to(`s:${st}`, { r: maxR * (0.66 + (evCount / maxEvents) * 0.34), n: evCount }, { r: 0, n: 0 });
      const r = node.r;

      ctx.save();
      if (activeCount > 0) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, r + 5 + pulse * 6, 0, Math.PI * 2);
        ctx.strokeStyle = hexToRgba(col, 0.35 + pulse * 0.35);
        ctx.lineWidth = 2.2;
        ctx.stroke();
      }

      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fillStyle = pal.surfaceRaised;
      ctx.fill();
      if (activeCount > 0) {
        ctx.fillStyle = hexToRgba(col, 0.22);
        ctx.fill();
      }
      ctx.lineWidth = activeCount > 0 ? 2.2 : 1.2;
      ctx.strokeStyle = activeCount > 0 ? col : pal.borderLight;
      ctx.stroke();

      drawIcon(ctx, phaseIcon(st), p.x, p.y - r * 0.24, Math.max(10, r * 0.62), col);
      ctx.fillStyle = pal.text;
      ctx.font = `700 ${Math.max(10, Math.round(r * 0.36))}px ${MONO_FONT}`;
      ctx.textAlign = 'center';
      ctx.fillText(String(Math.round(node.n)), p.x, p.y + r * 0.56);

      ctx.fillStyle = activeCount > 0 ? col : pal.muted;
      ctx.font = `700 11.5px ${UI_FONT}`;
      // The halo keeps the name readable over the lines.
      ctx.strokeStyle = pal.surface;
      ctx.lineWidth = 4;
      ctx.lineJoin = 'round';
      ctx.strokeText(phaseLabel(st), p.x, p.y + r + 17);
      ctx.fillText(phaseLabel(st), p.x, p.y + r + 17);
      if (activeCount > 0) {
        ctx.fillStyle = pal.text;
        ctx.font = `600 11px ${UI_FONT}`;
        ctx.fillText(`● ${activeCount} activo${activeCount > 1 ? 's' : ''}`, p.x, p.y + r + 32);
      }
      ctx.restore();
    }
    return transitions.size > 0;
  }
}
