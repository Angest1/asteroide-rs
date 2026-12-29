/**
 * Vista 8: Matriz de Colisiones — Interactive Agent × Target Weight Matrix (Canvas 2D).
 * Rows = Agent Sessions | Columns = Top Touched Files & Commands (shared/collided first).
 * Each cell encodes exact synaptic weight (`edge.weight`) & action color; multi-agent
 * collisions flare with a clear crimson warning frame. Zero clutter, 100% analytical.
 */
import {
  FPS,
  Flash,
  Tween,
  canvasSize,
  createLoop,
  drawRipple,
  edgeColor,
  fitCanvas,
  fitMiddle,
  fitText,
  hexToRgba,
  readRadarPalette,
  releaseCanvas,
  roundRectPath,
} from './radar-anim.js';
import { onLogoReady } from '../brand-logos.js';
import { drawMascot } from './status/mascot-canvas.js';
import { t as tr } from '../i18n.js';
import { drawIcon, nodeAction, nodeOps, phaseIcon, toneColor } from './radar-icons.js';
import { nodeName } from './radar-model.js';
import { phaseLabel, providerMeta } from './radar-graph.js';

export class RadarCouplingMatrixCanvas {
  constructor(canvas, { onSelectNode, onHoverNode }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSelectNode = onSelectNode;
    this.onHoverNode = onHoverNode;

    this.snapshot = null;
    this.cells = [];
    this.hoveredCell = null;
    this.visible = false;
    this.tween = new Tween(9);
    this.flash = new Flash();
    this.loop = createLoop((now, dt) => this.draw(dt), () => this.visible);
    onLogoReady(() => this.loop.start());

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.canvas.parentElement || this.canvas);

    this.canvas.addEventListener('pointermove', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const hit = this.hitTest(sx, sy);
      if (hit !== this.hoveredCell) {
        this.hoveredCell = hit;
        this.canvas.style.cursor = hit ? 'pointer' : 'default';
        this.loop.start();
      }
      if (hit) {
        this.onHoverNode?.({
          id: hit.target.id,
          kind: hit.target.kind,
          label: hit.target.label,
          phase: hit.session.phase,
          eventCount: hit.weight,
          subtitle: `${providerMeta(hit.session.provider).label} → ${tr(`graph.edge.${hit.kind}`, null, hit.kind)} ×${hit.weight}${hit.target.collision ? ` · ⚠ ${tr('leaf.collision')}` : ''}`,
        }, sx, sy);
      } else {
        this.onHoverNode?.(null, 0, 0);
      }
    });

    this.canvas.addEventListener('pointerleave', () => {
      this.hoveredCell = null;
      this.onHoverNode?.(null, 0, 0);
      this.loop.start();
    });

    this.canvas.addEventListener('click', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const hit = this.hitTest(e.clientX - rect.left, e.clientY - rect.top);
      if (hit) this.onSelectNode?.(hit.target);
    });
  }

  resize() {
    if (!fitCanvas(this.canvas, this.ctx)) return;
    this.draw(0);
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
    this.flash.update((snapshot?.edges || []).map((e) => [`${e.source}|${e.target}`, e.weight]));
    if (!this.visible) return;
    fitCanvas(this.canvas, this.ctx);
    this.loop.start();
  }

  hitTest(sx, sy) {
    for (const c of this.cells) {
      if (sx >= c.x && sx <= c.x + c.w && sy >= c.y && sy <= c.y + c.h) return c;
    }
    return null;
  }

  draw(dt) {
    const ctx = this.ctx;
    const rect = canvasSize(this.canvas);
    if (!rect.width || !rect.height) return;
    const pal = readRadarPalette();

    ctx.clearRect(0, 0, rect.width, rect.height);
    this.cells = [];
    this.tween.begin(dt);

    const sessions = (this.snapshot?.sessions || []).slice(0, 14);
    const edges = this.snapshot?.edges || [];
    const nodes = this.snapshot?.nodes || [];
    const ops = nodeOps(edges);

    // Rank targets: collisions first, then multi-session overlap, then total weight
    const targetSessions = new Map();
    const targetWeight = new Map();
    const pairEdge = new Map();
    for (const e of edges) {
      if (e.kind === 'belongs_to' || e.kind === 'delegates') continue;
      if (!targetSessions.has(e.target)) targetSessions.set(e.target, new Set());
      targetSessions.get(e.target).add(e.source);
      targetWeight.set(e.target, (targetWeight.get(e.target) || 0) + (e.weight || 1));
      const key = `${e.source}|${e.target}`;
      const prev = pairEdge.get(key);
      if (!prev || (e.weight || 1) > (prev.weight || 1)) pairEdge.set(key, e);
    }

    const targets = nodes
      .filter((n) => (n.kind === 'file' || n.kind === 'command') && targetSessions.has(n.id))
      .sort((a, b) =>
        (b.collision ? 1 : 0) - (a.collision ? 1 : 0)
        || (targetSessions.get(b.id)?.size || 0) - (targetSessions.get(a.id)?.size || 0)
        || (targetWeight.get(b.id) || 0) - (targetWeight.get(a.id) || 0)
        || a.id.localeCompare(b.id)
      )
      .slice(0, 18);

    const UI = '"Segoe UI", system-ui, sans-serif';
    const MONO = '"JetBrains Mono", Consolas, monospace';
    ctx.fillStyle = pal.muted;
    ctx.font = `600 11.5px ${UI}`;
    ctx.textAlign = 'left';
    const collided = targets.filter((t) => t.collision).length;
    ctx.fillText(`${tr('views.couplingTitle', { agents: sessions.length, targets: targets.length })}${collided ? ` · ${tr('views.couplingCollided', { count: collided })}` : ''}`, 16, 22);

    if (!sessions.length || !targets.length) {
      if (this.snapshot?.sessions?.length || this.snapshot?.nodes?.length) {
        ctx.font = `500 13px ${UI}`;
        ctx.textAlign = 'center';
        ctx.fillText(tr('views.couplingEmpty'), rect.width / 2, rect.height / 2);
      }
      return FPS.idle;
    }

    const rowLabelW = Math.min(320, Math.max(190, rect.width * 0.27));
    const colHeaderH = Math.min(176, Math.max(118, rect.height * 0.28));
    const padRight = 56;
    const padBottom = 20;
    const cellW = Math.min(64, Math.max(26, (rect.width - rowLabelW - padRight) / targets.length));
    const cellH = Math.min(46, Math.max(30, (rect.height - colHeaderH - padBottom) / sessions.length));
    const maxW = Math.max(1, ...[...pairEdge.values()].map((e) => e.weight || 1));
    const colX = (t, cIdx) => this.tween.to(`col:${t.id}`, { x: rowLabelW + cIdx * cellW, a: 1 }, { x: rowLabelW + cIdx * cellW + 24, a: 0 });

    // Draw rotated column headers
    targets.forEach((t, cIdx) => {
      const at = colX(t, cIdx);
      const shared = (targetSessions.get(t.id)?.size || 0) > 1;
      const action = nodeAction(t, ops.get(t.id));
      const color = t.collision ? pal.del : toneColor(action.tone, pal);
      ctx.save();
      ctx.globalAlpha = at.a;
      drawIcon(ctx, action.icon, at.x + cellW / 2, colHeaderH - 12, 14, color);
      ctx.translate(at.x + cellW / 2 + 2, colHeaderH - 24);
      ctx.rotate(-Math.PI / 4);
      ctx.fillStyle = t.collision ? pal.del : shared ? pal.exec : pal.text;
      ctx.font = `${t.collision || shared ? '700' : '500'} 11px ${MONO}`;
      ctx.textAlign = 'left';
      // As long as the header and the right edge allow, along the diagonal.
      const room = Math.min((colHeaderH - 32) * 1.35, (rect.width - at.x - cellW / 2 - 10) * 1.41);
      const name = t.kind === 'command' ? fitText(ctx, nodeName(t), room) : fitMiddle(ctx, t.label, room);
      ctx.fillText(name, 0, 0);
      ctx.restore();

      // Subtle collision column highlight
      if (t.collision) {
        ctx.fillStyle = hexToRgba(pal.del, 0.08);
        ctx.fillRect(at.x, colHeaderH, cellW, sessions.length * cellH);
      }
    });

    // Draw rows & weighted cells
    sessions.forEach((sess, rIdx) => {
      const row = this.tween.to(`row:${sess.sessionId}`, { y: colHeaderH + rIdx * cellH, a: 1 }, { y: colHeaderH + rIdx * cellH + 16, a: 0 });
      const y = row.y;
      const meta = providerMeta(sess.provider);
      const sessNodeId = `sess:${sess.sessionId}`;
      ctx.save();
      ctx.globalAlpha = row.a;

      // Row backdrop
      ctx.fillStyle = rIdx % 2 === 0 ? hexToRgba(pal.surface, 0.72) : hexToRgba(pal.surfaceRaised, 0.45);
      ctx.fillRect(12, y, rowLabelW + targets.length * cellW - 12, cellH - 2);

      // Provider strip + label
      ctx.fillStyle = meta.color;
      ctx.fillRect(12, y + 3, 3, cellH - 8);
      drawMascot(ctx, { id: sess.sessionId, provider: sess.provider, phase: sess.phase, active: sess.active, helper: sess.origin === 'subagent' }, 29, y + cellH / 2 + 1, 17, { color: pal.text });

      ctx.fillStyle = pal.text;
      ctx.font = `600 11.5px ${UI}`;
      ctx.textAlign = 'left';
      ctx.fillText(fitText(ctx, sess.title || meta.label, rowLabelW - 52), 44, y + cellH / 2 - 2);

      drawIcon(ctx, phaseIcon(sess.phase), 49, y + cellH / 2 + 7.5, 10, pal.muted);
      ctx.fillStyle = pal.muted;
      ctx.font = `500 10.5px ${UI}`;
      ctx.fillText(fitText(ctx, `${meta.label} · ${phaseLabel(sess.phase)}${sess.active ? ` · ${tr('common.live')}` : ''}`, rowLabelW - 66), 58, y + cellH / 2 + 11);

      targets.forEach((t, cIdx) => {
        const x = this.tween.items.get(`col:${t.id}`).x;
        const edge = pairEdge.get(`${sessNodeId}|${t.id}`);

        // Subtle grid cell frame
        ctx.strokeStyle = hexToRgba(pal.border, 0.5);
        ctx.lineWidth = 1;
        ctx.strokeRect(x + 1, y + 1, cellW - 2, cellH - 4);

        if (!edge) return;
        const w = edge.weight || 1;
        const cell = this.tween.to(`cell:${sessNodeId}|${t.id}`, { ratio: Math.min(1, w / maxW), s: 1 }, { ratio: 0, s: 0.2 });
        const col = t.collision ? pal.del : edgeColor(edge.kind, pal);
        const isHover = this.hoveredCell && this.hoveredCell.session.sessionId === sess.sessionId && this.hoveredCell.target.id === t.id;
        const cw = (cellW - 6) * cell.s;
        const ch = (cellH - 8) * cell.s;
        const cx = x + cellW / 2;
        const cy = y + cellH / 2 - 1;
        const age = this.flash.age(`${sessNodeId}|${t.id}`, performance.now());
        if (age !== null) drawRipple(ctx, cx - cw / 2, cy - ch / 2, cw, ch, 6, col, age);

        roundRectPath(ctx, cx - cw / 2, cy - ch / 2, cw, ch, 6);
        ctx.fillStyle = hexToRgba(col, 0.18 + cell.ratio * 0.44);
        ctx.fill();
        ctx.lineWidth = isHover ? 2 : t.collision ? 1.6 : 1;
        ctx.strokeStyle = isHover ? pal.text : col;
        ctx.stroke();

        const icon = nodeAction({ kind: t.kind, label: t.label, fullPath: t.fullPath }, new Set([edge.kind])).icon;
        const roomy = ch >= 30;
        if (roomy || cw >= 44) drawIcon(ctx, icon, roomy ? cx : cx - 9, roomy ? cy - 6 : cy, 12, pal.text);
        ctx.fillStyle = pal.text;
        ctx.font = `700 11px ${MONO}`;
        ctx.textAlign = 'center';
        ctx.fillText(String(w), roomy || cw < 44 ? cx : cx + 8, roomy ? cy + 11 : cy + 4);
        ctx.textAlign = 'left';

        this.cells.push({
          x: x + 2,
          y: y + 2,
          w: cellW - 4,
          h: cellH - 6,
          session: sess,
          target: t,
          weight: w,
          kind: edge.kind,
        });
      });
      ctx.restore();
    });
    this.tween.end();
    return this.tween.moving || this.flash.active(performance.now()) ? FPS.live : FPS.idle;
  }
}
