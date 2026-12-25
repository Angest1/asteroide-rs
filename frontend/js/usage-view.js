/**
 * Token totals of every provider, read from their own local history (`D-010`, `D-015`).
 * The headline leaves cache reads out: they repeat the same context and would hide the real work.
 */
import { api } from './api.js';
import { $, element } from './dom.js';
import { fmtCost, fmtTokens } from './format.js';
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
  for (let i = 0; i < days; i += 1) total += byDay[dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - i))] || 0;
  return total;
}

/** Sessions older than the radar history have no title: name them by provider and id. */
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
  if (!rows.length) return;
  const box = element('div', 'metrics-block');
  box.append(element('h4', 'metrics-subtitle', title));
  const max = Math.max(1, ...rows.map((r) => r.totalTokens));
  syncBarRows(box, rows.map((r) => ({ key: r.key, label: r.label, value: r.totalTokens, max, text: r.text })));
  root.append(box);
  return box;
}

export async function renderProviderUsage() {
  const root = $('#metrics-usage');
  if (!root) return;
  let usage;
  try {
    usage = await api('/api/usage');
  } catch (error) {
    lastSignature = '';
    root.replaceChildren(element('p', 'empty-copy', `No se pudieron leer los contadores: ${error.message}`));
    return;
  }
  const signature = JSON.stringify([usage, dayKey(new Date())]);
  if (signature === lastSignature && root.childElementCount) return;
  lastSignature = signature;

  const { total, progress } = usage;
  const byDay = usage.byDay || {};
  const out = document.createDocumentFragment();
  out.append(element('h3', 'metrics-title', 'Todos los proveedores'));
  if (!progress.complete) {
    const reading = element('p', 'stat-hint', `Leyendo el historial: ${progress.sourcesDone} de ${progress.sourcesTotal || '…'} archivos. Los totales siguen subiendo.`);
    reading.setAttribute('role', 'status');
    out.append(reading);
  }
  if (!total.requests) {
    if (progress.complete) out.append(element('p', 'empty-copy', 'Ningún proveedor ha guardado contadores de tokens en este equipo.'));
    root.replaceChildren(out);
    return;
  }

  const since = total.firstMs ? `desde el ${new Date(total.firstMs).toLocaleDateString()}` : '';
  const grid = element('div', 'stat-grid');
  grid.append(
    card('Total', total.totalTokens, since),
    card('Hoy', sumDays(byDay, 1)),
    card('Últimos 7 días', sumDays(byDay, 7)),
    card('Entrada nueva', total.inputTokens),
    card('Caché escrita', total.cacheWriteTokens),
    card('Salida', total.outputTokens, total.reasoningTokens ? `${fmtTokens(total.reasoningTokens)} de razonamiento` : ''),
    card('Caché leída', total.cacheReadTokens, 'aparte, no suma al total'),
  );
  out.append(grid);
  out.append(splitBar([
    { label: 'Entrada nueva', value: total.inputTokens, className: 'seg-in' },
    { label: 'Caché escrita', value: total.cacheWriteTokens, className: 'seg-write' },
    { label: 'Salida', value: total.outputTokens, className: 'seg-out' },
  ]));
  const legend = element('div', 'split-legend');
  for (const [name, cls] of [['Entrada nueva', 'seg-in'], ['Caché escrita', 'seg-write'], ['Salida', 'seg-out']]) legend.append(element('span', `legend-dot ${cls}`, name));
  out.append(legend);

  const withText = (rows) => rows.filter((r) => r.totalTokens > 0).map((r) => ({
    ...r,
    text: [fmtTokens(r.totalTokens), r.costUsd > 0 ? fmtCost(r.costUsd) : ''].filter(Boolean).join(' · '),
  }));
  const providers = block(out, 'Por proveedor (sin caché leída)', withText(usage.byProvider || []));
  for (const row of providers?.querySelectorAll('.bar-row') || []) row.querySelector('.bar-label').prepend(providerLogo(row.dataset.barKey));

  const notes = element('div', 'usage-notes');
  if (total.unsplitTokens) notes.append(element('p', 'stat-hint', `Codex: otros ${fmtTokens(total.unsplitTokens)} de hilos borrados, con caché incluida.`));
  for (const text of Object.values(usage.notes || {})) notes.append(element('p', 'stat-hint', text));
  if (notes.childElementCount) out.append(notes);

  block(out, 'Por modelo', withText(usage.byModel || []).slice(0, 8));
  block(out, 'Sesiones que más consumen', withText((usage.topSessions || []).map(named)).slice(0, 8));
  root.replaceChildren(out);
  renderHeatmap(byDay);
}
