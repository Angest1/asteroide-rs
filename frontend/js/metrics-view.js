/** Metrics UI primitives: animated counters, split bar, bar rows, and Tokens/day heatmap. */
import { $, element } from './dom.js';
import { fmtTokens } from './format.js';
import { t } from './i18n.js';
import { paintTokenGrid } from './token-grid.js';
import { renderProviderUsage } from './usage-view.js';

export function animateNumber(node, targetValue, formatter = (v) => String(v), duration = 650) {
  const rawTarget = typeof targetValue === 'number' ? targetValue : Number(targetValue) || 0;
  const prevRaw = node.dataset.rawVal !== undefined ? Number(node.dataset.rawVal) : NaN;
  if (Number.isFinite(prevRaw) && prevRaw === rawTarget && node.textContent.trim() !== '') return;

  if (node._animFrame) cancelAnimationFrame(node._animFrame);
  node.dataset.rawVal = String(rawTarget);

  const startVal = Number.isFinite(prevRaw) ? prevRaw : 0;
  const diff = rawTarget - startVal;
  const startTime = performance.now();
  node.classList.add('number-rolling');

  function step(now) {
    const elapsed = now - startTime;
    const progress = Math.min(elapsed / duration, 1);
    const ease = 1 - Math.pow(1 - progress, 3.5);
    node.textContent = formatter(Math.round(startVal + diff * ease));
    if (progress < 1) {
      node._animFrame = requestAnimationFrame(step);
    } else {
      node.textContent = formatter(rawTarget);
      node.classList.remove('number-rolling');
      node._animFrame = null;
    }
  }
  node._animFrame = requestAnimationFrame(step);
}

function barWidthPct(value, max) {
  return max > 0 ? Math.max(2, Math.round((value / max) * 100)) : 0;
}

function barRow(label, value, max, text, rawValue = null, formatter = null) {
  const row = element('div', 'bar-row');
  row.append(element('span', 'bar-label', label));
  const track = element('div', 'bar-track');
  const fill = element('div', 'bar-fill');
  fill.style.width = '0%';
  track.append(fill);
  const valNode = element('span', 'bar-value', text);
  row.append(track, valNode);
  requestAnimationFrame(() => {
    const pct = barWidthPct(value, max);
    fill.dataset.widthPct = String(pct);
    fill.style.width = `${pct}%`;
    if (rawValue !== null && formatter) animateNumber(valNode, rawValue, formatter);
  });
  return row;
}

function updateBarRow(row, label, value, max, text, rawValue = null, formatter = null) {
  const labelNode = row.querySelector('.bar-label');
  if (labelNode && labelNode.textContent !== label) labelNode.textContent = label;
  const fill = row.querySelector('.bar-fill');
  if (fill) {
    const pct = barWidthPct(value, max);
    if (fill.dataset.widthPct !== String(pct)) {
      fill.dataset.widthPct = String(pct);
      fill.style.width = `${pct}%`;
    }
  }
  const valNode = row.querySelector('.bar-value');
  if (!valNode) return;
  if (rawValue !== null && formatter) animateNumber(valNode, rawValue, formatter);
  else if (valNode.textContent !== text) valNode.textContent = text;
}

export function syncBarRows(parent, rows) {
  const existing = new Map([...parent.querySelectorAll(':scope > .bar-row')].map((row) => [row.dataset.barKey || '', row]));
  const seen = new Set();
  for (const item of rows) {
    seen.add(item.key);
    let row = existing.get(item.key);
    if (!row) {
      row = barRow(item.label, item.value, item.max, item.text, item.rawValue ?? null, item.formatter ?? null);
      row.dataset.barKey = item.key;
      parent.append(row);
    } else {
      updateBarRow(row, item.label, item.value, item.max, item.text, item.rawValue ?? null, item.formatter ?? null);
    }
  }
  for (const [key, row] of existing) {
    if (!seen.has(key)) row.remove();
  }
}

export function splitBar(parts) {
  const track = element('div', 'split-bar');
  const total = parts.reduce((sum, part) => sum + part.value, 0);
  for (const part of parts) {
    if (!part.value) continue;
    const segment = element('div', `split-seg ${part.className}`);
    segment.style.width = `${total ? (part.value / total) * 100 : 0}%`;
    segment.title = `${part.label}: ${fmtTokens(part.value)}`;
    track.append(segment);
  }
  return track;
}

export function renderHeatmap(byDay = {}) {
  const root = $('#metrics-heatmap');
  if (!root) return;
  let card = root.querySelector(':scope > .heatmap-card');
  if (!card) {
    card = element('div', 'heatmap-card');
    const scroll = element('div', 'heatmap-scroll');
    scroll.append(element('div', 'heatmap'));
    const legend = element('div', 'heatmap-legend');
    legend.append(element('span', 'heatmap-total'), element('span', 'spacer'), element('span', '', t('metrics.less', null, 'Menos')));
    for (const level of [1, 2, 3, 4]) legend.append(element('span', `heatmap-cell lvl-${level}`));
    legend.append(element('span', '', t('metrics.more', null, 'Más')));
    card.append(element('h3', 'metrics-title', t('kpi.tokensDayFull', null, 'Tokens por día')), scroll, legend);
    root.replaceChildren(card);
  }
  const { total, activeDays } = paintTokenGrid(card.querySelector('.heatmap'), byDay);
  const el = card.querySelector('.heatmap-total');
  if (el) el.textContent = `${fmtTokens(total)} · ${activeDays}d`;
}

export function showMetrics(force = false) {
  void renderProviderUsage(force);
}
