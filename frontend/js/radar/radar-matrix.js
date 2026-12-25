/**
 * Vista 4: Matrix & Swimlane Timeline — Live Execution Lanes + Codebase File Heatmap.
 * Top: Canvas 2D horizontal swimlane Gantt timeline per session with glowing event pips.
 * Bottom: Interactive file activity heatmap sorted by touch intensity and multi-agent collisions.
 */
import { element } from '../dom.js';
import { phaseLabel, providerMeta } from './radar-graph.js';

function phaseColor(phase, fileAction) {
  if (fileAction === 'delete' || phase === 'error') return '#f87171';
  if (fileAction === 'edit' || fileAction === 'write' || phase === 'editing') return '#34d399';
  if (phase === 'running_command') return '#fbbf24';
  if (phase === 'thinking' || phase === 'planning') return '#c084fc';
  return '#38bdf8';
}

function baseName(p) {
  const s = String(p || '');
  const parts = s.split(/[\\/]/);
  return parts[parts.length - 1] || s;
}

function fmtClock(ms) {
  const d = new Date(ms);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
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

    this.resizeObserver = new ResizeObserver(() => this.resize());
    if (this.canvas.parentElement) this.resizeObserver.observe(this.canvas.parentElement);

    this.canvas.addEventListener('pointermove', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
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
      const pip = this.hitTestPip(e.clientX - rect.left, e.clientY - rect.top);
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
      this.resize();
      this.render();
    }
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(rect.width * dpr);
    this.canvas.height = Math.round(rect.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.drawSwimlanes();
  }

  setData(snapshot, selectedId) {
    this.snapshot = snapshot;
    this.selectedId = selectedId;
    if (this.visible) this.render();
  }

  render() {
    this.drawSwimlanes();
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
    const ctx = this.ctx;
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    const cs = getComputedStyle(document.documentElement);
    const bg = cs.getPropertyValue('--bg-deep').trim() || '#07080d';
    const surface = cs.getPropertyValue('--surface').trim() || '#16192b';
    const border = cs.getPropertyValue('--border').trim() || '#242942';
    const text = cs.getPropertyValue('--text').trim() || '#f5f7fc';
    const muted = cs.getPropertyValue('--muted').trim() || '#929cb8';
    const accent = cs.getPropertyValue('--accent').trim() || '#60a5fa';

    ctx.clearRect(0, 0, rect.width, rect.height);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, rect.width, rect.height);

    const sessions = (this.snapshot?.sessions || []).slice(0, 10);
    const events = this.snapshot?.recentEvents || [];
    this.pips = [];

    if (!sessions.length) {
      ctx.fillStyle = muted;
      ctx.font = '500 12.5px "Segoe UI", system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Sin carriles activos en esta ventana temporal.', rect.width / 2, rect.height / 2);
      return;
    }

    const labelW = 195;
    const padRight = 24;
    const headerH = 28;
    const trackW = Math.max(120, rect.width - labelW - padRight);
    const rowH = Math.max(28, Math.min(44, (rect.height - headerH - 12) / sessions.length));

    const now = this.snapshot?.generatedAtMs || Date.now();
    const minEvTs = events.reduce((acc, ev) => Math.min(acc, ev.timestampMs), now - 60_000);
    const spanMs = Math.max(30_000, now - minEvTs);
    const startMs = now - spanMs;

    // Vertical time ticks
    const ticks = 5;
    ctx.save();
    for (let i = 0; i <= ticks; i += 1) {
      const frac = i / ticks;
      const tx = labelW + frac * trackW;
      ctx.beginPath();
      ctx.moveTo(tx, headerH);
      ctx.lineTo(tx, rect.height - 6);
      ctx.strokeStyle = i === ticks ? accent : border;
      ctx.globalAlpha = i === ticks ? 0.65 : 0.45;
      ctx.lineWidth = i === ticks ? 1.5 : 1;
      ctx.stroke();

      ctx.globalAlpha = 1;
      ctx.fillStyle = i === ticks ? accent : muted;
      ctx.font = '600 10px "JetBrains Mono", Consolas, monospace';
      ctx.textAlign = i === ticks ? 'right' : 'center';
      const label = i === ticks ? 'AHORA' : fmtClock(startMs + frac * spanMs);
      ctx.fillText(label, tx, 18);
    }
    ctx.restore();

    // Draw each session lane
    sessions.forEach((sess, idx) => {
      const y = headerH + idx * rowH;
      const cy = y + rowH / 2;
      const meta = providerMeta(sess.provider);

      // Alternating lane backdrop
      ctx.fillStyle = idx % 2 === 0 ? surface : 'rgba(22, 25, 43, 0.45)';
      ctx.fillRect(0, y + 2, rect.width, rowH - 4);

      // Left provider pill & label
      ctx.fillStyle = meta.color;
      ctx.fillRect(4, y + 6, 4, rowH - 12);

      ctx.fillStyle = text;
      ctx.font = '600 11.5px "Segoe UI", system-ui, sans-serif';
      ctx.textAlign = 'left';
      const title = (sess.title || meta.label).slice(0, 20);
      ctx.fillText(`${sess.active ? '● ' : '○ '}${title}`, 14, cy - 1);

      ctx.fillStyle = muted;
      ctx.font = '600 9.5px "JetBrains Mono", Consolas, monospace';
      ctx.fillText(`${meta.emblem} · ${phaseLabel(sess.phase)}`, 14, cy + 11);

      // Track baseline
      ctx.beginPath();
      ctx.moveTo(labelW, cy);
      ctx.lineTo(labelW + trackW, cy);
      ctx.strokeStyle = border;
      ctx.lineWidth = 1;
      ctx.stroke();

      // Plot events belonging to this session
      const laneEvents = events.filter((ev) => ev.sessionId === sess.sessionId);
      for (const ev of laneEvents) {
        const frac = Math.max(0, Math.min(1, (ev.timestampMs - startMs) / spanMs));
        const px = labelW + frac * trackW;
        const col = phaseColor(ev.phase, ev.fileAction);

        ctx.save();
        ctx.beginPath();
        ctx.arc(px, cy, ev.fileAction === 'edit' || ev.fileAction === 'write' ? 5.5 : 4.2, 0, Math.PI * 2);
        ctx.fillStyle = col;
        ctx.globalAlpha = 0.88;
        ctx.fill();
        ctx.strokeStyle = bg;
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.restore();

        this.pips.push({
          x: px,
          y: cy,
          ev,
          sessionLabel: sess.title || meta.label,
          targetNodeId: ev.targetPath ? `file:${ev.targetPath}` : `sess:${sess.sessionId}`,
        });
      }
    });
  }

  renderHeatmap() {
    if (!this.heatmapHost) return;
    this.heatmapHost.replaceChildren();

    const files = (this.snapshot?.nodes || [])
      .filter((n) => n.kind === 'file' || n.kind === 'command')
      .sort((a, b) => (b.collision ? 1 : 0) - (a.collision ? 1 : 0) || b.eventCount - a.eventCount)
      .slice(0, 48);

    if (!files.length) {
      this.heatmapHost.append(element('p', 'muted', 'Sin archivos ni comandos registrados en la ventana actual.'));
      return;
    }

    const maxCount = Math.max(1, ...files.map((f) => f.eventCount || 1));
    const edges = this.snapshot?.edges || [];
    const sessById = new Map((this.snapshot?.sessions || []).map((s) => [`sess:${s.sessionId}`, s]));

    for (const node of files) {
      const intensity = Math.max(0.18, Math.min(1, (node.eventCount || 1) / maxCount));
      const tile = element(
        'button',
        `heatmap-tile${node.collision ? ' is-collision' : ''}${this.selectedId === node.id ? ' is-selected' : ''}`,
      );
      tile.type = 'button';
      tile.title = node.fullPath || node.label;

      const top = element('div', 'heatmap-tile-top');
      top.append(
        element('span', 'heatmap-tile-kind', node.collision ? '⚠ COLISIÓN' : node.kind === 'command' ? 'CMD' : 'FILE'),
        element('span', 'heatmap-tile-count', `×${node.eventCount}`),
      );
      tile.append(top);
      tile.append(element('div', 'heatmap-tile-name radar-mono', node.label));

      // Heat bar
      const bar = element('div', 'heatmap-bar');
      const fill = element('div', `heatmap-bar-fill${node.collision ? ' collision' : node.kind === 'command' ? ' exec' : node.heat > 0.65 ? ' write' : ' read'}`);
      fill.style.width = `${Math.round(intensity * 100)}%`;
      bar.append(fill);
      tile.append(bar);

      // Provider dots touching this file
      const touchingProvs = new Set();
      for (const e of edges) {
        if (e.target === node.id) {
          const s = sessById.get(e.source);
          if (s) touchingProvs.add(s.provider);
        }
      }
      if (touchingProvs.size) {
        const dots = element('div', 'heatmap-providers');
        for (const p of touchingProvs) {
          const meta = providerMeta(p);
          const badge = element('span', 'heatmap-prov-pill', meta.emblem);
          badge.style.borderColor = meta.color;
          badge.style.color = meta.color;
          dots.append(badge);
        }
        tile.append(dots);
      }

      tile.addEventListener('click', () => {
        this.selectedId = node.id;
        this.onSelectNode?.(node);
      });
      this.heatmapHost.append(tile);
    }
  }
}
