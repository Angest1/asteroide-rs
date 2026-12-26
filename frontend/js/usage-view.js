/**
 * Token totals of every local provider (`D-010`, `D-015`).
 * Uses unified `fmtTokens` (`k`/`M`/`B`) across every card and bar row.
 */
import { api } from './api.js';
import { $, element } from './dom.js';
import { fmtCost, fmtTokens } from './format.js';
import { t } from './i18n.js';
import { providerLogo } from './brand-logos.js';
import { providerMeta } from './radar/radar-graph.js';
import { renderHeatmap, splitBar, syncBarRows } from './metrics-view.js';

let lastSignature = '';

function dayKey(date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
}

function sumDays(byDay, days) {
  const now = new Date();
  let total = 0;
  for (let i = 0; i < days; i += 1) {
    total += byDay[dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - i))] || 0;
  }
  return total;
}

function named(row) {
  if (row.label !== row.key) return row;
  const [provider, ...rest] = row.key.split(':');
  return { ...row, label: `${providerMeta(provider).label} · ${rest.join(':').replace(/^ses_/, '').slice(0, 8)}` };
}

function card(label, value, hint = '') {
  const el = element('div', 'stat-card');
  el.append(element('small', '', label), element('strong', '', fmtTokens(value)));
  if (hint) el.append(element('span', 'stat-hint', hint));
  return el;
}

function block(root, title, rows) {
  if (!rows.length) return null;
  const box = element('div', 'metrics-block');
  box.append(element('h4', 'metrics-subtitle', title));
  const max = Math.max(1, ...rows.map((r) => r.totalTokens));
  syncBarRows(box, rows.map((r) => ({ key: r.key, label: r.label, value: r.totalTokens, max, text: r.text })));
  root.append(box);
  return box;
}

export async function renderProviderUsage(force = false) {
  const root = $('#metrics-usage');
  if (!root) return;
  let usage;
  try {
    usage = await api('/api/usage');
  } catch (error) {
    lastSignature = '';
    root.replaceChildren(element('p', 'empty-copy', error.message));
    return;
  }
  const signature = JSON.stringify([usage, dayKey(new Date())]);
  if (!force && signature === lastSignature && root.childElementCount) return;
  lastSignature = signature;

  const { total, progress } = usage;
  const byDay = usage.byDay || {};
  const out = document.createDocumentFragment();
  out.append(element('h3', 'metrics-title', t('metrics.allProviders', null, 'Todos los proveedores')));
  if (!progress.complete) {
    const reading = element('p', 'stat-hint', `${t('kpi.readingHistory')} (${progress.sourcesDone}/${progress.sourcesTotal || '…'})`);
    reading.setAttribute('role', 'status');
    out.append(reading);
  }
  if (!total.requests) {
    if (progress.complete) out.append(element('p', 'empty-copy', t('metrics.empty', null, 'Ningún proveedor ha guardado contadores de tokens en este equipo.')));
    root.replaceChildren(out);
    renderHeatmap(byDay);
    return;
  }

  const since = total.firstMs ? new Date(total.firstMs).toLocaleDateString() : '';
  const grid = element('div', 'stat-grid');
  grid.append(
    card(t('metrics.total', null, 'Total'), total.totalTokens, since),
    card(t('metrics.today', null, 'Hoy'), sumDays(byDay, 1)),
    card(t('metrics.last7Days', null, 'Últimos 7 días'), sumDays(byDay, 7)),
    card(t('metrics.input', null, 'Entrada'), total.inputTokens),
    card(t('metrics.output', null, 'Salida'), total.outputTokens, total.reasoningTokens ? `${fmtTokens(total.reasoningTokens)} reasoning` : ''),
    card(t('metrics.cache', null, 'Caché'), (total.cacheReadTokens || 0) + (total.cacheWriteTokens || 0), `${fmtTokens(total.cacheReadTokens || 0)} read · ${fmtTokens(total.cacheWriteTokens || 0)} write`),
  );
  out.append(grid);
  out.append(splitBar([
    { label: t('metrics.input', null, 'Entrada'), value: total.inputTokens, className: 'seg-in' },
    { label: t('metrics.cacheWrite', null, 'Caché escrita'), value: total.cacheWriteTokens, className: 'seg-write' },
    { label: t('metrics.output', null, 'Salida'), value: total.outputTokens, className: 'seg-out' },
  ]));
  const legend = element('div', 'split-legend');
  for (const [name, cls] of [
    [t('metrics.input', null, 'Entrada'), 'seg-in'],
    [t('metrics.cacheWrite', null, 'Caché escrita'), 'seg-write'],
    [t('metrics.output', null, 'Salida'), 'seg-out'],
  ]) legend.append(element('span', `legend-dot ${cls}`, name));
  out.append(legend);

  const withText = (rows) => rows.filter((r) => r.totalTokens > 0).map((r) => ({
    ...r,
    text: [fmtTokens(r.totalTokens), r.costUsd > 0 ? fmtCost(r.costUsd) : ''].filter(Boolean).join(' · '),
  }));
  const providers = block(out, t('metrics.byProvider', null, 'Por proveedor'), withText(usage.byProvider || []));
  for (const row of providers?.querySelectorAll('.bar-row') || []) {
    row.querySelector('.bar-label')?.prepend(providerLogo(row.dataset.barKey));
  }
  block(out, t('metrics.byModel', null, 'Por modelo'), withText(usage.byModel || []).slice(0, 8));
  block(out, t('metrics.topSessions', null, 'Sesiones con mayor consumo'), withText((usage.topSessions || []).map(named)).slice(0, 8));
  root.replaceChildren(out);
  renderHeatmap(byDay);
}
