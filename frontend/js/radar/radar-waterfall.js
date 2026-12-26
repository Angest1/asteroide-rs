/**
 * Parallel Waterfall Timeline renderer for Cronología (`ADR-0009`).
 * Renders real OTLP + hook + transcript spans ordered causally by `parentSpanId` / `parentSessionId`,
 * differentiating model inference, tool execution, subagents, MCP calls, context, and waiting_human pauses.
 */
import { fmtCostCompact, fmtDurationCompact, fmtTokens, modelLabel } from '../format.js';
import { t } from '../i18n.js';
import { drawLogo } from '../brand-logos.js';
import {
  canvasSize,
  fitCanvas,
  fitText,
  hexToRgba,
  readRadarPalette,
  roundRectPath,
} from './radar-anim.js';
import { providerMeta } from './radar-graph.js';

const clockFmt = new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

function spanColor(span, pal) {
  if (span.semanticState === 'failed' || span.semanticState === 'permission_denied' || span.semanticState === 'turn_failed') {
    return pal.del;
  }
  switch (span.kind) {
    case 'waiting_human': return pal.exec;
    case 'model': return pal.think;
    case 'subagent': return pal.accent;
    case 'mcp': return pal.read;
    case 'context': return pal.muted;
    case 'batch': return pal.plan;
    default: return pal.write;
  }
}

/** Order spans into a flat depth-annotated waterfall tree using parentSpanId and parentSessionId. */
export function buildWaterfallRows(spans, sessions) {
  if (!Array.isArray(spans) || !spans.length) return [];
  const sessionTitle = new Map((sessions || []).map((s) => [s.id || s.sessionId, s.title || s.id]));
  const bySpanId = new Map();
  for (const sp of spans) {
    if (sp.spanId) bySpanId.set(sp.spanId, sp);
  }
  const children = new Map();
  const roots = [];
  for (const sp of spans) {
    const parent = sp.parentSpanId && bySpanId.has(sp.parentSpanId) ? sp.parentSpanId : null;
    if (parent) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(sp);
    } else {
      roots.push(sp);
    }
  }
  const sortStart = (a, b) => (a.startMs - b.startMs) || a.id.localeCompare(b.id);
  roots.sort(sortStart);
  const rows = [];
  const visit = (sp, depth) => {
    rows.push({
      span: sp,
      depth: Math.min(depth, 5),
      sessionLabel: sessionTitle.get(sp.sessionId) || sp.sessionId,
    });
    const kids = (children.get(sp.spanId) || []).sort(sortStart);
    for (const kid of kids) visit(kid, depth + 1);
  };
  for (const root of roots) {
    const baseDepth = root.parentSessionId ? 1 : 0;
    visit(root, baseDepth);
  }
  return rows;
}

export class WaterfallRenderer {
  constructor(canvas, { onSelectNode, onHoverNode }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSelectNode = onSelectNode;
    this.onHoverNode = onHoverNode;
    this.bars = [];
  }

  hitTest(sx, sy) {
    for (let i = this.bars.length - 1; i >= 0; i -= 1) {
      const b = this.bars[i];
      if (sx >= b.x - 4 && sx <= b.x + b.w + 4 && sy >= b.y && sy <= b.y + b.h) return b;
    }
    return null;
  }

  describeBar(bar) {
    const sp = bar.span;
    const dur = Math.max(0, (sp.endMs || Date.now()) - sp.startMs);
    const parts = [
      t(`waterfall.kind.${sp.kind}`, null, sp.kind),
      sp.endMs ? fmtDurationCompact(dur) : t('waterfall.activeNow'),
      modelLabel(sp.model),
      sp.tokens ? `${fmtTokens((sp.tokens.inputTokens || 0) + (sp.tokens.outputTokens || 0))} tok` : '',
      sp.costUsd ? fmtCostCompact(sp.costUsd) : '',
    ].filter(Boolean);
    return {
      id: `sess:${sp.sessionId}`,
      kind: 'session',
      label: sp.name || bar.sessionLabel,
      phase: sp.semanticState,
      eventCount: 1,
      subtitle: `${providerMeta(sp.provider).label} · ${parts.join(' · ')}`,
    };
  }

  draw(snapshot) {
    const ctx = this.ctx;
    const rect = canvasSize(this.canvas);
    if (!rect.width || !rect.height) return false;
    fitCanvas(this.canvas, ctx);

    const pal = readRadarPalette();
    ctx.clearRect(0, 0, rect.width, rect.height);
    this.bars = [];

    const rows = buildWaterfallRows(snapshot?.spans || [], snapshot?.sessions || []);
    if (!rows.length) {
      ctx.fillStyle = pal.muted;
      ctx.font = '500 12.5px "Segoe UI", system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(t('waterfall.empty'), rect.width / 2, rect.height / 2);
      return false;
    }

    const headerH = 30;
    const rowH = 28;
    const maxRows = Math.max(1, Math.floor((rect.height - headerH - 8) / rowH));
    const visible = rows.slice(-maxRows);

    const now = snapshot?.generatedAtMs || Date.now();
    let minStart = Infinity;
    let maxEnd = -Infinity;
    for (const { span } of visible) {
      minStart = Math.min(minStart, span.startMs);
      maxEnd = Math.max(maxEnd, span.endMs || now);
    }
    const spanMs = Math.max(2_000, maxEnd - minStart);
    const narrow = rect.width < 560;
    const labelW = narrow ? 156 : Math.min(310, Math.max(210, rect.width * 0.3));
    const padRight = 24;
    const trackW = Math.max(120, rect.width - labelW - padRight);

    // Legend bar in top-left header
    const legendItems = [
      ['model', pal.think],
      ['tool', pal.write],
      ['subagent', pal.accent],
      ['waiting_human', pal.exec],
      ['mcp', pal.read],
    ];
    let lx = 10;
    ctx.font = '500 10.5px "Segoe UI", system-ui, sans-serif';
    ctx.textAlign = 'left';
    for (const [kind, col] of legendItems) {
      const label = t(`waterfall.kind.${kind}`, null, kind);
      const w = ctx.measureText(label).width + 18;
      if (lx + w > labelW - 6) break;
      ctx.fillStyle = col;
      ctx.fillRect(lx, 11, 8, 8);
      ctx.fillStyle = pal.muted;
      ctx.fillText(label, lx + 12, 19);
      lx += w + 4;
    }

    // Time ticks
    const ticks = Math.max(2, Math.min(5, Math.floor(trackW / 100)));
    for (let i = 0; i <= ticks; i += 1) {
      const frac = i / ticks;
      const tx = labelW + frac * trackW;
      ctx.beginPath();
      ctx.moveTo(tx, headerH);
      ctx.lineTo(tx, headerH + visible.length * rowH);
      ctx.strokeStyle = i === ticks ? pal.accent : pal.border;
      ctx.globalAlpha = i === ticks ? 0.85 : 0.45;
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.globalAlpha = 1;
      ctx.fillStyle = i === ticks ? pal.accent : pal.muted;
      ctx.font = '600 10.5px "JetBrains Mono", Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.fillText(clockFmt.format(minStart + frac * spanMs), tx, 19);
    }

    // Rows & bars
    visible.forEach((row, idx) => {
      const y = headerH + idx * rowH;
      const cy = y + rowH / 2;
      const sp = row.span;
      const col = spanColor(sp, pal);

      ctx.fillStyle = idx % 2 === 0 ? pal.surface : hexToRgba(pal.surfaceRaised, 0.42);
      ctx.fillRect(0, y + 1, rect.width, rowH - 2);

      const indent = row.depth * 14;
      drawLogo(ctx, sp.provider, 16 + indent, cy, 13, pal.text);

      ctx.fillStyle = pal.text;
      ctx.font = '500 11.5px "Segoe UI", system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText(fitText(ctx, sp.name || row.sessionLabel, labelW - 36 - indent), 28 + indent, cy + 4);

      const x0 = labelW + Math.max(0, Math.min(1, (sp.startMs - minStart) / spanMs)) * trackW;
      const x1 = labelW + Math.max(0, Math.min(1, ((sp.endMs || now) - minStart) / spanMs)) * trackW;
      const bw = Math.max(6, x1 - x0);
      const bh = 14;
      const by = cy - bh / 2;

      roundRectPath(ctx, x0, by, bw, bh, 4);
      ctx.fillStyle = hexToRgba(col, sp.kind === 'waiting_human' ? 0.82 : 0.68);
      ctx.fill();
      ctx.strokeStyle = col;
      ctx.lineWidth = sp.endMs ? 1 : 1.5;
      ctx.stroke();

      // Duration label inside or beside bar
      const durLabel = sp.endMs ? fmtDurationCompact(sp.endMs - sp.startMs) : t('waterfall.activeNow');
      ctx.font = '600 10px "JetBrains Mono", Consolas, monospace';
      ctx.fillStyle = pal.muted;
      if (x0 + bw + 44 < rect.width) {
        ctx.fillText(durLabel, x0 + bw + 6, cy + 3.5);
      }

      this.bars.push({ x: x0, y: by, w: bw, h: bh, span: sp, sessionLabel: row.sessionLabel });
    });

    return visible.some(({ span }) => !span.endMs);
  }
}
