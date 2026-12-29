/**
 * Vista 3: Flujo de Pesos — Weighted Alluvial / Sankey Flow Diagram (Canvas 2D, 60 FPS).
 * Visually explains where AI cognitive weight & effort is flowing across 4 semantic stages:
 *   Col 0: Proveedores -> Col 1: Fases Cognitivas -> Col 2: Acciones -> Col 3: Top Objetivos
 * Ribbon thickness strictly encodes real event/edge weight; hovering highlights causal paths.
 * Boxes and ribbons glide to their new size on every update.
 */
import {
  Flash,
  Tween,
  baseName,
  canvasSize,
  FPS,
  createLoop,
  paintCard,
  drawRipple,
  edgeColor,
  fitCanvas,
  fitMiddle,
  fitText,
  hexToRgba,
  phaseColor,
  readRadarPalette,
  releaseCanvas,
  roundRectPath,
  wrapText,
} from './radar-anim.js';
import { drawLogo, onLogoReady } from '../brand-logos.js';
import { t as tr, tPlural } from '../i18n.js';
import { phaseLabel, providerMeta } from './radar-graph.js';
import { drawIcon, fileIcon, phaseIcon } from './radar-icons.js';
import { fileNodeId, shortCommand } from './radar-model.js';

/** Commands can contain any visible character, so the pairs join with a control one. */
const SEP = '\u0000';

const OPERATION = {
  read: ['operation.read', 'file'],
  search: ['operation.search', 'search'],
  edit: ['operation.edit', 'pencil'],
  write: ['operation.write', 'file-plus'],
  delete: ['operation.delete', 'trash'],
  exec: ['operation.exec', 'terminal'],
  tool: ['operation.tool', 'wrench'],
  other: ['operation.other', 'brain'],
};

const UI_FONT = '"Segoe UI", system-ui, sans-serif';
const MONO_FONT = '"JetBrains Mono", Consolas, monospace';

export class RadarSankeyCanvas {
  constructor(canvas, { onSelectNode, onHoverNode }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSelectNode = onSelectNode;
    this.onHoverNode = onHoverNode;

    this.snapshot = null;
    this.boxes = [];
    this.ribbons = [];
    this.hoveredBox = null;
    this.selectedId = null;
    this.visible = false;
    this.tween = new Tween(8);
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
      const nextKey = hit ? hit.key : null;
      if (nextKey !== (this.hoveredBox?.key || null)) {
        this.hoveredBox = hit;
        this.canvas.style.cursor = hit ? 'pointer' : 'default';
        this.loop.start();
      }
      if (hit) {
        this.onHoverNode?.({
          id: hit.nodeId || hit.key,
          kind: hit.kind,
          label: hit.label,
          phase: hit.phase || null,
          eventCount: hit.value,
          subtitle: tr('operation.weight', { column: hit.colTitle, n: hit.value, pct: hit.pct }),
        }, sx, sy);
      } else {
        this.onHoverNode?.(null, 0, 0);
      }
    });

    this.canvas.addEventListener('pointerleave', () => {
      this.hoveredBox = null;
      this.onHoverNode?.(null, 0, 0);
      this.loop.start();
    });

    this.canvas.addEventListener('click', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const hit = this.hitTest(e.clientX - rect.left, e.clientY - rect.top);
      if (!hit?.nodeId || !this.snapshot) return;
      const node = (this.snapshot.nodes || []).find((n) => n.id === hit.nodeId);
      if (node) {
        this.selectedId = node.id;
        this.onSelectNode?.(node);
      }
    });
  }

  resize() {
    if (!fitCanvas(this.canvas, this.ctx)) return;
    this.rebuildLayout();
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
    fitCanvas(this.canvas, this.ctx);
    this.rebuildLayout();
    this.flash.update(this.boxes.map((b) => [b.key, b.value]));
    this.loop.start();
  }

  hitTest(sx, sy) {
    for (const box of this.boxes) {
      if (sx >= box.x && sx <= box.x + box.w && sy >= box.y && sy <= box.y + box.h) {
        return box;
      }
    }
    return null;
  }

  rebuildLayout() {
    this.boxes = [];
    this.ribbons = [];
    const rect = canvasSize(this.canvas);
    if (!rect.width || !rect.height || !this.snapshot) return;

    const events = (this.snapshot.recentEvents || []).filter((ev) => ev.kind !== 'phase_changed');
    if (!events.length) return;

    const provCounts = new Map();
    const phaseCounts = new Map();
    const actionCounts = new Map();
    const targetCounts = new Map();
    const targetNames = new Map();

    const l01 = new Map();
    const l12 = new Map();
    const l23 = new Map();

    const inc = (map, k, v = 1) => map.set(k, (map.get(k) || 0) + v);

    for (const ev of events) {
      const pKey = `prov:${ev.provider}`;
      const phKey = `phase:${ev.phase || 'idle'}`;
      const actRaw = ev.fileAction || (ev.commandSummary ? 'exec' : ev.toolName ? 'tool' : 'other');
      const aKey = `act:${actRaw}`;
      const tRaw = ev.targetPath ? fileNodeId(ev.targetPath) : ev.commandSummary ? `cmd:${shortCommand(ev.commandSummary)}` : null;

      inc(provCounts, pKey);
      inc(phaseCounts, phKey);
      inc(actionCounts, aKey);
      inc(l01, `${pKey}${SEP}${phKey}`);
      inc(l12, `${phKey}${SEP}${aKey}`);
      if (tRaw) {
        inc(targetCounts, tRaw);
        inc(l23, `${aKey}${SEP}${tRaw}`);
        targetNames.set(tRaw, ev.targetPath || shortCommand(ev.commandSummary));
      }
    }

    const narrow = rect.width < 640;
    const topY = 52;
    const bottomPad = 20;
    const usableH = Math.max(120, rect.height - topY - bottomPad);

    // Keep as many targets as fit with a readable height.
    const topTargets = [...targetCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, Math.max(5, Math.min(12, Math.floor(usableH / 40))));
    const allowedTargets = new Set(topTargets.map(([k]) => k));
    const byWeight = (map) => [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

    const cols = [
      {
        title: tr('common.provider'),
        items: byWeight(provCounts).map(([k, v]) => {
          const prov = k.slice(5);
          const meta = providerMeta(prov);
          return { key: k, label: meta.label, value: v, tone: ['provider', prov], logo: prov, kind: 'session' };
        }),
      },
      {
        title: tr('common.phase'),
        items: byWeight(phaseCounts).slice(0, 7).map(([k, v]) => {
          const ph = k.slice(6);
          return { key: k, label: phaseLabel(ph), value: v, tone: ['phase', ph], icon: phaseIcon(ph), kind: 'phase', phase: ph };
        }),
      },
      {
        title: tr('operation.title'),
        items: byWeight(actionCounts).map(([k, v]) => {
          const act = k.slice(4);
          const [label, icon] = OPERATION[act] || [act, 'wrench'];
          return { key: k, label: tr(label), value: v, tone: ['action', act], icon, kind: 'action' };
        }),
      },
      {
        title: narrow ? tr('operation.target') : tr('common.filesAndCommands'),
        items: topTargets.map(([k, v]) => {
          const isFile = k.startsWith('file:');
          const name = targetNames.get(k);
          return {
            key: k,
            nodeId: isFile ? k : null,
            label: isFile ? baseName(name) : name,
            value: v,
            tone: ['target', isFile ? 'file' : 'command'],
            icon: isFile ? fileIcon(name) : 'terminal',
            kind: isFile ? 'file' : 'command',
          };
        }),
      },
    ];

    const padX = narrow ? 10 : 24;
    const room = rect.width - padX * 2;
    // The last column holds names and commands, so it is the widest.
    const base = narrow ? (room - 3 * 14) / 4.4 : Math.min(170, Math.max(112, room * 0.155));
    const widths = [base, base, base, narrow ? base * 1.4 : Math.min(330, Math.max(base, room * 0.27))];
    const colGap = (room - widths.reduce((a, b) => a + b, 0)) / 3;
    const boxMap = new Map();

    let x = padX;
    cols.forEach((col, cIdx) => {
      const total = Math.max(1, col.items.reduce((s, it) => s + it.value, 0));
      const gap = 8;
      const availH = Math.max(40, usableH - Math.max(0, col.items.length - 1) * gap);
      const floor = Math.min(30, availH / Math.max(1, col.items.length));
      let y = topY;

      for (const it of col.items) {
        const h = floor + (it.value / total) * Math.max(0, availH - floor * col.items.length);
        const box = {
          ...it,
          colIdx: cIdx,
          colTitle: col.title,
          colTotal: total,
          x,
          y,
          w: widths[cIdx],
          h,
          pct: Math.round((it.value / total) * 100),
          outOffset: 0,
          inOffset: 0,
        };
        this.boxes.push(box);
        boxMap.set(box.key, box);
        y += h + gap;
      }
      x += widths[cIdx] + colGap;
    });

    const addLinks = (linkMap, filterTarget = null) => {
      const entries = [...linkMap.entries()].sort((a, b) => b[1] - a[1]);
      for (const [pair, weight] of entries) {
        const [srcKey, dstKey] = pair.split(SEP);
        if (filterTarget && !filterTarget.has(dstKey)) continue;
        const src = boxMap.get(srcKey);
        const dst = boxMap.get(dstKey);
        if (!src || !dst) continue;
        const srcH = Math.max(2, (weight / Math.max(1, src.value)) * src.h);
        const dstH = Math.max(2, (weight / Math.max(1, dst.value)) * dst.h);
        this.ribbons.push({ key: pair, src, dst, weight, srcOff: src.outOffset, srcH, dstOff: dst.inOffset, dstH });
        src.outOffset += srcH;
        dst.inOffset += dstH;
      }
    };

    addLinks(l01);
    addLinks(l12);
    addLinks(l23, allowedTargets);
  }

  color([type, value], pal) {
    if (type === 'provider') return providerMeta(value).color;
    if (type === 'phase') return phaseColor(value, pal);
    if (type === 'action') return value === 'other' ? pal.think : value === 'tool' ? pal.accent : edgeColor(value, pal);
    return value === 'file' ? pal.accent : pal.exec;
  }

  draw(now, dt) {
    const ctx = this.ctx;
    const rect = canvasSize(this.canvas);
    if (!rect.width || !rect.height) return;
    const pal = readRadarPalette();
    const still = this.tween.still;

    ctx.clearRect(0, 0, rect.width, rect.height);

    if (!this.boxes.length) {
      if (this.snapshot?.sessions?.length || this.snapshot?.nodes?.length) {
        ctx.fillStyle = pal.muted;
        ctx.font = `500 13px ${UI_FONT}`;
        ctx.textAlign = 'center';
        ctx.fillText(tr('operation.notEnough'), rect.width / 2, rect.height / 2);
      }
      return FPS.idle;
    }

    this.tween.begin(dt);
    const shown = new Map();
    for (const b of this.boxes) {
      const at = this.tween.to(b.key, { x: b.x, y: b.y, w: b.w, h: b.h, a: 1 }, { x: b.x, y: b.y + b.h / 2, w: b.w, h: 0, a: 0 });
      shown.set(b.key, at);
    }

    // Column headers
    const drawnCols = new Set();
    for (const b of this.boxes) {
      if (drawnCols.has(b.colIdx)) continue;
      drawnCols.add(b.colIdx);
      ctx.fillStyle = pal.text;
      ctx.font = `700 12px ${UI_FONT}`;
      ctx.textAlign = 'left';
      ctx.fillText(b.colTitle, b.x, 24);
      ctx.fillStyle = pal.muted;
      ctx.font = `500 11px ${MONO_FONT}`;
      ctx.fillText(tPlural('graph.eventsCount', b.colTotal), b.x, 40);
    }

    const hoverKey = this.hoveredBox?.key || null;

    // 1. Draw translucent weighted Sankey ribbons
    for (const r of this.ribbons) {
      const src = shown.get(r.src.key);
      const dst = shown.get(r.dst.key);
      const band = this.tween.to(`r:${r.key}`, { so: r.srcOff, sh: r.srcH, dO: r.dstOff, dh: r.dstH }, { so: r.srcOff, sh: 0, dO: r.dstOff, dh: 0 });
      const sy0 = src.y + Math.min(band.so, src.h);
      const sy1 = Math.min(src.y + src.h, sy0 + band.sh);
      const dy0 = dst.y + Math.min(band.dO, dst.h);
      const dy1 = Math.min(dst.y + dst.h, dy0 + band.dh);
      const isFocus = hoverKey && (r.src.key === hoverKey || r.dst.key === hoverKey);
      const dimmed = hoverKey && !isFocus;
      const x0 = src.x + src.w;
      const x1 = dst.x;
      const mx = (x0 + x1) / 2;
      const from = this.color(r.src.tone, pal);

      const grad = ctx.createLinearGradient(x0, 0, x1, 0);
      grad.addColorStop(0, hexToRgba(from, isFocus ? 0.52 : dimmed ? 0.06 : 0.28));
      grad.addColorStop(1, hexToRgba(this.color(r.dst.tone, pal), isFocus ? 0.52 : dimmed ? 0.06 : 0.24));

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(x0, sy0);
      ctx.bezierCurveTo(mx, sy0, mx, dy0, x1, dy0);
      ctx.lineTo(x1, dy1);
      ctx.bezierCurveTo(mx, dy1, mx, sy1, x0, sy1);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();

      // Flow streaks inside active ribbons: more of them on heavier ones.
      if (!still && !dimmed) {
        const dots = Math.min(3, Math.ceil(r.weight / 3));
        const cy0 = (sy0 + sy1) / 2;
        const cy1 = (dy0 + dy1) / 2;
        ctx.fillStyle = from;
        for (let k = 0; k < dots; k += 1) {
          const t = ((now / 2100) + k / dots + (r.weight * 0.17) + (r.srcOff * 0.01)) % 1;
          const u = 1 - t;
          const px = u * u * u * x0 + 3 * u * u * t * mx + 3 * u * t * t * mx + t * t * t * x1;
          const py = u * u * u * cy0 + 3 * u * u * t * cy0 + 3 * u * t * t * cy1 + t * t * t * cy1;
          ctx.globalAlpha = (isFocus ? 0.95 : 0.65) * Math.sin(t * Math.PI);
          ctx.beginPath();
          ctx.arc(px, py, Math.min(4, 1.8 + Math.log2(r.weight + 1) * 0.6), 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
    }

    // 2. Draw stage boxes
    for (const b of this.boxes) {
      const at = shown.get(b.key);
      const color = this.color(b.tone, pal);
      const isHover = hoverKey === b.key;
      const isConnected = !hoverKey || isHover || this.ribbons.some((r) => (r.src.key === hoverKey && r.dst.key === b.key) || (r.dst.key === hoverKey && r.src.key === b.key));

      ctx.save();
      ctx.globalAlpha = (isConnected ? 1 : 0.34) * at.a;
      const age = this.flash.age(b.key, performance.now());
      if (age !== null) drawRipple(ctx, at.x, at.y, at.w, at.h, 9, color, age);
      paintCard(ctx, at.x, at.y, at.w, at.h, 9, pal, {
        accent: color,
        border: isHover ? pal.text : hexToRgba(color, 0.42),
        lineWidth: isHover ? 1.8 : 1,
      });

      if (at.h >= 16) {
        ctx.beginPath();
        ctx.rect(at.x, at.y, at.w, at.h);
        ctx.clip();
        const cy = at.y + at.h / 2;
        const icon = 17;
        const ix = at.x + 12 + icon / 2;
        if (b.logo) drawLogo(ctx, b.logo, ix, cy, icon, pal.text);
        else drawIcon(ctx, b.icon, ix, cy, icon, color);

        const tx = at.x + 12 + icon + 7;
        const inline = at.h < 40;
        const value = inline ? String(b.value) : `${b.value} · ${b.pct} %`;
        ctx.font = `700 11px ${MONO_FONT}`;
        const valueW = inline ? ctx.measureText(value).width + 10 : 0;
        const room = at.x + at.w - tx - 8 - valueW;
        ctx.textAlign = 'left';
        ctx.fillStyle = pal.text;
        ctx.font = `600 11.5px ${UI_FONT}`;
        // Tall boxes show the whole name on several lines before any cut.
        const lines = inline
          ? [b.kind === 'file' ? fitMiddle(ctx, b.label, room) : fitText(ctx, b.label, room)]
          : wrapText(ctx, b.label, room, Math.max(1, Math.min(4, Math.floor((at.h - 20) / 15))));
        const top = inline ? cy + 4 : cy - (lines.length * 15) / 2 + 4;
        lines.forEach((line, i) => ctx.fillText(line, tx, top + i * 15));
        ctx.fillStyle = pal.muted;
        ctx.font = `700 11px ${MONO_FONT}`;
        if (inline) {
          ctx.textAlign = 'right';
          ctx.fillText(value, at.x + at.w - 7, cy + 4);
        } else {
          ctx.fillText(value, tx, top + lines.length * 15);
        }
      }
      ctx.restore();
    }
    this.tween.end();
    if (this.tween.moving || this.flash.active(performance.now())) return FPS.live;
    return still || !this.ribbons.length ? FPS.idle : FPS.live;
  }
}
