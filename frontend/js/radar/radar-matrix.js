/**
 * Vista 6: Matrix & Swimlane Timeline — Continuous Execution Spans + Codebase File Heatmap.
 * Top: Canvas 2D horizontal swimlane Gantt timeline per session with continuous activity spans
 *      and glowing event pips (shows duration of work blocks, not just isolated dots).
 * Bottom: Interactive file activity heatmap sorted deterministically by collisions & weight.
 */
import { modelLabel } from '../format.js';
import { element } from '../dom.js';
import { canvasSize, createLoop, fitCanvas, fitText, hexToRgba, prefersReducedMotion, readRadarPalette, releaseCanvas } from './radar-anim.js';
import { onLogoReady, providerLogo } from '../brand-logos.js';
import { drawMascot } from './status/mascot-canvas.js';
import { phaseLabel, providerMeta } from './radar-graph.js';
import { actionIcon, drawIcon, eventAction, nodeAction, nodeOps, phaseIcon } from './radar-icons.js';
import { t } from '../i18n.js';
import { morph } from './radar-morph.js';
import { ago, commandText, fileNodeId, nodeName } from './radar-model.js';
import { WaterfallRenderer } from './radar-waterfall.js';

function eventColor(phase, fileAction, pal) {
  if (fileAction === 'delete' || phase === 'error') return pal.del;
  if (fileAction === 'edit' || fileAction === 'write' || phase === 'editing') return pal.write;
  if (phase === 'running_command') return pal.exec;
  if (phase === 'thinking' || phase === 'planning') return pal.think;
  return pal.read;
}

function baseName(p) {
  const s = String(p || '');
  const parts = s.split(/[\\/]/);
  return parts[parts.length - 1] || s;
}

// One formatter for every mark: building one per call was a tenth of the view's work.
const clockFormat = new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

function fmtClock(ms) {
  return clockFormat.format(ms);
}

export class RadarMatrixView {
  constructor(canvas, heatmapHost, { onSelectNode, onHoverNode }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.heatmapHost = heatmapHost;
    this.onSelectNode = onSelectNode;
    this.onHoverNode = onHoverNode;

    this.snapshot = null;
    this.selectedId = null;
    this.pips = [];
    this.visible = false;
    this.still = prefersReducedMotion();
    this.born = new Map();
    this.waterfall = new WaterfallRenderer(canvas, { onSelectNode, onHoverNode });
    this.loop = createLoop(() => this.drawSwimlanes(), () => this.visible);
    onLogoReady(() => this.loop.start());

    this.resizeObserver = new ResizeObserver(() => this.resize());
    if (this.canvas.parentElement) this.resizeObserver.observe(this.canvas.parentElement);

    this.canvas.addEventListener('pointermove', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const wfBar = this.waterfall.hitTest(sx, sy);
      if (wfBar) {
        this.canvas.style.cursor = 'pointer';
        this.onHoverNode?.(this.waterfall.describeBar(wfBar), sx, sy);
        return;
      }
      const pip = this.hitTestPip(sx, sy);
      this.canvas.style.cursor = pip ? 'pointer' : 'default';
      if (pip) {
        this.onHoverNode?.({
          id: pip.targetNodeId,
          kind: pip.ev.targetPath ? 'file' : 'session',
          label: pip.ev.targetPath ? baseName(pip.ev.targetPath) : (pip.ev.commandSummary || pip.ev.toolName || pip.sessionLabel),
          phase: pip.ev.phase,
          eventCount: 1,
          subtitle: `${providerMeta(pip.ev.provider).label} · ${fmtClock(pip.ev.timestampMs)}`,
        }, sx, sy);
      } else {
        this.onHoverNode?.(null, 0, 0);
      }
    });

    this.canvas.addEventListener('pointerleave', () => this.onHoverNode?.(null, 0, 0));

    this.canvas.addEventListener('click', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const wfBar = this.waterfall.hitTest(sx, sy);
      if (wfBar && this.snapshot) {
        const node = (this.snapshot.nodes || []).find((n) => n.id === `sess:${wfBar.span.sessionId}`);
        if (node) {
          this.selectedId = node.id;
          this.onSelectNode?.(node);
        }
        return;
      }
      const pip = this.hitTestPip(sx, sy);
      if (!pip || !this.snapshot) return;
      const node = (this.snapshot.nodes || []).find((n) => n.id === pip.targetNodeId)
        || (this.snapshot.nodes || []).find((n) => n.id === `sess:${pip.ev.sessionId}`);
      if (node) {
        this.selectedId = node.id;
        this.onSelectNode?.(node);
      }
    });
  }

  setVisible(isVisible) {
    this.visible = isVisible;
    if (isVisible) {
      this.render();
    } else {
      this.loop.stop();
      releaseCanvas(this.canvas);
    }
  }

  resize() {
    if (!fitCanvas(this.canvas, this.ctx)) return;
    this.drawSwimlanes();
  }

  setData(snapshot, selectedId) {
    this.snapshot = snapshot;
    this.selectedId = selectedId;
    if (this.visible) this.render();
  }

  render() {
    fitCanvas(this.canvas, this.ctx);
    this.loop.start();
    this.renderHeatmap();
  }

  hitTestPip(sx, sy) {
    for (let i = this.pips.length - 1; i >= 0; i -= 1) {
      const p = this.pips[i];
      if (Math.hypot(sx - p.x, sy - p.y) <= 9) return p;
    }
    return null;
  }

  drawSwimlanes() {
    if (Array.isArray(this.snapshot?.spans) && this.snapshot.spans.length > 0) {
      this.pips = [];
      const active = this.waterfall.draw(this.snapshot);
      return active ? 2 : 0;
    }
    const ctx = this.ctx;
    const rect = canvasSize(this.canvas);
    if (!rect.width || !rect.height) return;

    const pal = readRadarPalette();
    ctx.clearRect(0, 0, rect.width, rect.height);

    const all = [...(this.snapshot?.sessions || [])]
      .sort((a, b) => (b.active ? 1 : 0) - (a.active ? 1 : 0) || a.sessionId.localeCompare(b.sessionId));
    const events = this.snapshot?.recentEvents || [];
    const withEvents = new Set(events.map((ev) => ev.sessionId));
    const busy = all.filter((s) => s.active || withEvents.has(s.sessionId));
    // Only whole rows: agents without anything to draw leave first.
    const fit = Math.max(1, Math.floor((rect.height - 34) / 32));
    const sessions = (busy.length ? busy : all).slice(0, fit);
    this.pips = [];

    if (!sessions.length) {
      if (this.snapshot?.sessions?.length || this.snapshot?.nodes?.length) {
        ctx.fillStyle = pal.muted;
        ctx.font = '500 12.5px "Segoe UI", system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(t('common.noPeriodActivity'), rect.width / 2, rect.height / 2);
      }
      return;
    }

    const narrow = rect.width < 560;
    const labelW = narrow ? 150 : Math.min(300, Math.max(198, rect.width * 0.26));
    const padRight = 36;
    const headerH = 28;
    const trackW = Math.max(120, rect.width - labelW - padRight);
    const rowH = Math.max(32, Math.min(44, (rect.height - headerH - 6) / sessions.length));

    // The clock of this computer, so the marks slide instead of jumping with each update.
    const now = this.still ? this.snapshot?.generatedAtMs || Date.now() : Date.now();
    const minEvTs = events.reduce((acc, ev) => Math.min(acc, ev.timestampMs), now - 60_000);
    const spanMs = Math.max(30_000, now - minEvTs);
    const startMs = now - spanMs;

    // Row bands go below the time lines, and the activity marks above both.
    sessions.forEach((sess, idx) => {
      const y = headerH + idx * rowH;
      ctx.fillStyle = idx % 2 === 0 ? pal.surface : hexToRgba(pal.surfaceRaised, 0.45);
      ctx.fillRect(0, y + 2, rect.width, rowH - 4);
    });

    if (all.length > sessions.length) {
      ctx.fillStyle = pal.muted;
      ctx.font = '500 11px "Segoe UI", system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText(t('views.agentsShown', { n: sessions.length, total: all.length }), 14, 18);
    }

    // Vertical time ticks
    // As many hours as fit without touching.
    const ticks = Math.max(1, Math.min(5, Math.floor(trackW / 96)));
    ctx.save();
    for (let i = 0; i <= ticks; i += 1) {
      const frac = i / ticks;
      const tx = labelW + frac * trackW;
      ctx.beginPath();
      ctx.moveTo(tx, headerH);
      ctx.lineTo(tx, headerH + sessions.length * rowH);
      ctx.strokeStyle = i === ticks ? pal.accent : pal.border;
      ctx.globalAlpha = i === ticks ? 1 : 0.6;
      ctx.lineWidth = i === ticks ? 2 : 1;
      ctx.stroke();

      ctx.globalAlpha = 1;
      ctx.fillStyle = i === ticks ? pal.accent : pal.muted;
      ctx.font = '600 11px "JetBrains Mono", Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.fillText(i === ticks ? t('common.now') : fmtClock(startMs + frac * spanMs), tx, 18);
    }
    ctx.restore();

    sessions.forEach((sess, idx) => {
      const y = headerH + idx * rowH;
      const cy = y + rowH / 2;
      const meta = providerMeta(sess.provider);

      ctx.fillStyle = meta.color;
      ctx.fillRect(4, y + 6, 3, rowH - 12);
      drawMascot(ctx, { id: sess.sessionId, provider: sess.provider, phase: sess.phase, active: sess.active, helper: sess.origin === 'subagent' }, 22, cy + 2, 17, { color: pal.text });

      ctx.fillStyle = pal.text;
      ctx.font = '600 11.5px "Segoe UI", system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText(fitText(ctx, sess.title || meta.label, labelW - 46), 37, cy - 2);

      drawIcon(ctx, phaseIcon(sess.phase), 42, cy + 7.5, 10, pal.muted);
      ctx.fillStyle = pal.muted;
      ctx.font = '500 10.5px "Segoe UI", system-ui, sans-serif';
      ctx.fillText(fitText(ctx, `${modelLabel(sess.model) || meta.label} · ${phaseLabel(sess.phase)}${sess.active ? ` · ${t('common.live')}` : ''}`, labelW - 60), 51, cy + 11);

      ctx.beginPath();
      ctx.moveTo(labelW, cy);
      ctx.lineTo(labelW + trackW, cy);
      ctx.strokeStyle = pal.border;
      ctx.lineWidth = 1;
      ctx.stroke();

      const laneEvents = events
        .filter((ev) => ev.sessionId === sess.sessionId)
        .sort((a, b) => a.timestampMs - b.timestampMs);

      // Draw continuous activity span bars between nearby events (<18% of window)
      for (let i = 1; i < laneEvents.length; i += 1) {
        const prev = laneEvents[i - 1];
        const curr = laneEvents[i];
        const x0 = labelW + Math.max(0, Math.min(1, (prev.timestampMs - startMs) / spanMs)) * trackW;
        const x1 = labelW + Math.max(0, Math.min(1, (curr.timestampMs - startMs) / spanMs)) * trackW;
        if (x1 - x0 > 1 && x1 - x0 < trackW * 0.25) {
          ctx.fillStyle = hexToRgba(eventColor(curr.phase, curr.fileAction, pal), 0.26);
          ctx.fillRect(x0, cy - 4, x1 - x0, 8);
        }
      }

      let lastIconX = -Infinity;
      for (const ev of laneEvents) {
        const frac = Math.max(0, Math.min(1, (ev.timestampMs - startMs) / spanMs));
        const px = labelW + frac * trackW;
        const col = eventColor(ev.phase, ev.fileAction, pal);
        // A new mark pops in.
        const key = `${ev.sessionId}|${ev.timestampMs}|${ev.callId || ev.targetPath || ev.commandSummary || ''}`;
        if (!this.born.has(key)) this.born.set(key, this.born.size && this.primed ? performance.now() : 0);
        const age = this.still ? 1 : Math.min(1, (performance.now() - this.born.get(key)) / 600);
        const pop = 1 + Math.sin(age * Math.PI) * 0.8;
        // Marks with room carry their icon; crowded ones stay as dots.
        const roomy = px - lastIconX >= 18;
        if (roomy) lastIconX = px;
        const radius = (roomy ? 8.5 : 3.5) * pop;

        ctx.save();
        ctx.beginPath();
        ctx.arc(px, cy, radius, 0, Math.PI * 2);
        ctx.fillStyle = col;
        ctx.fill();
        ctx.strokeStyle = pal.bg;
        ctx.lineWidth = 1.5;
        ctx.stroke();
        if (age < 1) {
          ctx.globalAlpha = 1 - age;
          ctx.beginPath();
          ctx.arc(px, cy, radius + age * 14, 0, Math.PI * 2);
          ctx.strokeStyle = col;
          ctx.stroke();
          ctx.globalAlpha = 1;
        }
        if (roomy) drawIcon(ctx, eventAction(ev).icon, px, cy, 10.5 * pop, pal.bg);
        ctx.restore();

        this.pips.push({
          x: px,
          y: cy,
          ev,
          sessionLabel: sess.title || meta.label,
          targetNodeId: ev.targetPath ? fileNodeId(ev.targetPath) : `sess:${ev.sessionId}`,
        });
      }
    });
    if (events.length) this.primed = true;
  }

  renderHeatmap() {
    if (!this.heatmapHost) return;

    const files = (this.snapshot?.nodes || [])
      .filter((n) => n.kind === 'file' || n.kind === 'command')
      .sort((a, b) => (b.collision ? 1 : 0) - (a.collision ? 1 : 0) || b.eventCount - a.eventCount || a.id.localeCompare(b.id))
      .slice(0, 48);

    if (!files.length) {
      morph(this.heatmapHost, [element('p', 'muted', t('views.heatmapEmpty'))]);
      return;
    }

    const maxCount = Math.max(1, ...files.map((f) => f.eventCount || 1));
    const edges = this.snapshot?.edges || [];
    const ops = nodeOps(edges);
    const sessById = new Map((this.snapshot?.sessions || []).map((s) => [`sess:${s.sessionId}`, s]));

    morph(this.heatmapHost, files.map((node) => {
      const intensity = Math.max(0.18, Math.min(1, (node.eventCount || 1) / maxCount));
      const isCmd = node.kind === 'command';
      const action = nodeAction({ ...node, background: isCmd && node.subtitle === 'background' }, ops.get(node.id));
      const tile = element(
        'button',
        `heatmap-tile${node.collision ? ' is-collision' : ''}${this.selectedId === node.id ? ' is-selected' : ''}`,
      );
      tile.type = 'button';
      tile.dataset.key = node.id;
      tile.title = node.fullPath || commandText(node);

      const top = element('div', 'heatmap-tile-top');
      const kind = element('span', `heatmap-tile-kind tone-${action.tone}`);
      kind.append(actionIcon(action.icon), node.collision ? t('leaf.collision') : isCmd ? t('leaf.command') : t('leaf.file'));
      const count = element('span', 'heatmap-tile-count', `×${node.eventCount} · ${ago(node.lastActivityMs)}`);
      count.dataset.flash = '';
      top.append(kind, count);
      tile.append(top);
      tile.append(element('div', 'heatmap-tile-name radar-mono', nodeName(node)));
      if (!isCmd && node.fullPath) tile.append(element('div', 'heatmap-tile-path radar-mono', node.fullPath));

      const bar = element('div', 'heatmap-bar');
      const fill = element('div', `heatmap-bar-fill${node.collision ? ' collision' : isCmd ? ' exec' : action.tone === 'write' ? ' write' : ' read'}`);
      fill.style.transform = `scaleX(${intensity.toFixed(3)})`;
      bar.append(fill);
      tile.append(bar);

      const touching = new Set();
      for (const e of edges) {
        if (e.target === node.id && sessById.has(e.source)) touching.add(sessById.get(e.source).provider);
      }
      if (touching.size) {
        const marks = element('div', 'heatmap-providers');
        for (const p of touching) {
          const badge = element('span', 'heatmap-prov-pill');
          badge.append(providerLogo(p), providerMeta(p).label);
          marks.append(badge);
        }
        tile.append(marks);
      }

      tile.onclick = () => {
        this.selectedId = node.id;
        this.onSelectNode?.(node);
      };
      return tile;
    }));
  }
}
