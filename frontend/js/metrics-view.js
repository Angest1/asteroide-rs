import { api } from './api.js';
import { $, element } from './dom.js';
import { duration, fmtCost, fmtTokens, stamp, wallClockMs } from './format.js';
import { effectiveUsage } from './messages-view.js';
import { gated, metricsSignature, safeSignature, safely } from './render.js';
import { S } from './state.js';

export function sumMessages(messages) {
  const totals = { messages: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0, cost: 0, duration: 0, tools: 0 };
  for (const message of messages) {
    if (message.role === 'user' || message.role === 'system') continue;
    totals.messages += 1; totals.tools += message.usage?.toolCalls ?? message.tools?.length ?? 0;
    const usage = effectiveUsage(message); if (!usage) continue;
    totals.input += usage.inputTokens ?? 0; totals.output += usage.outputTokens ?? 0; totals.cacheRead += usage.cacheReadTokens ?? 0;
    totals.cacheWrite += usage.cacheWriteTokens ?? 0; totals.reasoning += usage.reasoningTokens ?? 0;
    totals.total += usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) + (usage.outputTokens ?? 0);
    totals.cost += usage.costUsd ?? 0; totals.duration += usage.durationMs ?? 0;
  }
  return totals;
}

/** Real elapsed time of the conversation: each interaction counts its overlapping turns once. */
export function conversationWallClock(messages) {
  let total = 0;
  let interaction = [];
  for (const message of messages) {
    if (message.role === 'user') {
      total += wallClockMs(interaction);
      interaction = [];
    } else if (message.role === 'agent') interaction.push(message);
  }
  return total + wallClockMs(interaction);
}

export function animateNumber(node, targetValue, formatter = (v) => String(v), duration = 650) {
  const rawTarget = typeof targetValue === 'number' ? targetValue : Number(targetValue) || 0;
  const prevRaw = node.dataset.rawVal !== undefined ? Number(node.dataset.rawVal) : NaN;

  // Unchanged value: leave the node alone so chat refreshes do not re-trigger number-rolling.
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
    // Exponential deceleration like a casino slot machine wheel settling
    const ease = 1 - Math.pow(1 - progress, 3.5);
    const current = Math.round(startVal + diff * ease);
    node.textContent = formatter(current);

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

export function barWidthPct(value, max) {
  return max > 0 ? Math.max(2, Math.round(value / max * 100)) : 0;
}

export function barRow(label, value, max, text, rawValue = null, formatter = null) {
  const row = element('div', 'bar-row');
  row.append(element('span', 'bar-label', label));
  const track = element('div', 'bar-track'); const fill = element('div', 'bar-fill');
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

export function updateBarRow(row, label, value, max, text, rawValue = null, formatter = null) {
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
    segment.style.width = `${total ? part.value / total * 100 : 0}%`;
    segment.title = `${part.label}: ${fmtTokens(part.value)}`;
    track.append(segment);
  }
  return track;
}

export function totalsStats(totals, parent) {
  let grid = parent.querySelector('.stat-grid');
  const prompt = totals.input + totals.cacheRead + totals.cacheWrite;
  const cardsData = [
    { label: 'Tokens totales', raw: totals.total, fmt: fmtTokens, hint: `${totals.messages} respuestas` },
    { label: 'Entrada', raw: totals.input, fmt: fmtTokens, hint: 'sin caché' },
    { label: 'Salida', raw: totals.output, fmt: fmtTokens, hint: '' },
    { label: 'Caché leída', raw: totals.cacheRead, fmt: fmtTokens, hint: prompt ? `${Math.round(totals.cacheRead / prompt * 100)}% del prompt` : '' },
    { label: 'Razonamiento', raw: totals.reasoning, fmt: fmtTokens, hint: '' },
    { label: 'Costo', raw: totals.cost, fmt: (v) => fmtCost(v), hint: totals.cost ? 'reportado por Claude' : 'solo Claude lo reporta' },
    { label: 'Tiempo de agente', raw: totals.duration, fmt: (v) => duration(v), hint: 'suma de turnos; puede solaparse' },
    ...(totals.wall === undefined ? [] : [{ label: 'Tiempo real', raw: totals.wall, fmt: (v) => duration(v), hint: 'sin sumar etapas en paralelo' }]),
    { label: 'Herramientas', raw: totals.tools, fmt: (v) => String(v), hint: '' },
  ];

  if (!grid) {
    grid = element('div', 'stat-grid');
    for (const card of cardsData) {
      const cardEl = element('div', 'stat-card');
      const strong = element('strong', '', '0');
      cardEl.append(element('small', '', card.label), strong);
      if (card.hint) cardEl.append(element('span', 'stat-hint', card.hint));
      grid.append(cardEl);
      animateNumber(strong, card.raw, card.fmt);
    }
    parent.append(grid);
    parent.append(splitBar([
      { label: 'Entrada', value: totals.input, className: 'seg-in' },
      { label: 'Caché leída', value: totals.cacheRead, className: 'seg-cache' },
      { label: 'Caché escrita', value: totals.cacheWrite, className: 'seg-write' },
      { label: 'Salida', value: totals.output, className: 'seg-out' },
    ]));
    const legend = element('div', 'split-legend');
    for (const [name, className] of [['Entrada', 'seg-in'], ['Caché leída', 'seg-cache'], ['Caché escrita', 'seg-write'], ['Salida', 'seg-out']]) {
      legend.append(element('span', `legend-dot ${className}`, name));
    }
    parent.append(legend);
  } else {
    const cardEls = grid.querySelectorAll('.stat-card');
    cardsData.forEach((card, index) => {
      const cardEl = cardEls[index];
      if (!cardEl) return;
      const strong = cardEl.querySelector('strong');
      if (strong) animateNumber(strong, card.raw, card.fmt);
      let hintEl = cardEl.querySelector('.stat-hint');
      if (card.hint) {
        if (!hintEl) {
          hintEl = element('span', 'stat-hint', card.hint);
          cardEl.append(hintEl);
        } else if (hintEl.textContent !== card.hint) {
          hintEl.textContent = card.hint;
        }
      } else if (hintEl) {
        hintEl.remove();
      }
    });

    const split = parent.querySelector('.split-bar');
    if (split) {
      const parts = [
        { label: 'Entrada', value: totals.input, className: 'seg-in' },
        { label: 'Caché leída', value: totals.cacheRead, className: 'seg-cache' },
        { label: 'Caché escrita', value: totals.cacheWrite, className: 'seg-write' },
        { label: 'Salida', value: totals.output, className: 'seg-out' },
      ];
      const sum = parts.reduce((acc, p) => acc + p.value, 0);
      parts.forEach((part) => {
        let seg = split.querySelector(`.split-seg.${part.className}`);
        if (part.value > 0) {
          if (!seg) {
            seg = element('div', `split-seg ${part.className}`);
            split.append(seg);
          }
          const width = `${sum ? part.value / sum * 100 : 0}%`;
          if (seg.style.width !== width) seg.style.width = width;
          const title = `${part.label}: ${fmtTokens(part.value)}`;
          if (seg.title !== title) seg.title = title;
        } else if (seg) {
          seg.remove();
        }
      });
    }
  }
}

export function heatLevel(value, max) {
  const ratio = max > 0 ? value / max : 0;
  if (ratio > 0.66) return 4;
  if (ratio > 0.33) return 3;
  if (ratio > 0.1) return 2;
  return 1;
}

export function renderHeatmap(byDay = {}) {
  const root = $('#metrics-heatmap'); root.replaceChildren();
  const weeks = 20;
  const end = new Date(); end.setHours(0, 0, 0, 0);
  const pad = (value) => String(value).padStart(2, '0');
  const keyOf = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const max = Math.max(1, ...Object.values(byDay));
  // Build a fixed weeks*7 grid from local date components. Never add hours via setDate: across a DST change that
  // shifts midnight to 01:00, the loop would skip today (and its only data point), showing an all-zero heatmap.
  const start = new Date(end.getFullYear(), end.getMonth(), end.getDate() - (end.getDay() + (weeks - 1) * 7));
  const card = element('div', 'heatmap-card');
  const scroll = element('div', 'heatmap-scroll');
  const grid = element('div', 'heatmap');
  let total = 0; let activeDays = 0;
  for (let index = 0; index < weeks * 7; index += 1) {
    const date = new Date(start.getFullYear(), start.getMonth(), start.getDate() + index);
    const inRange = date <= end;
    const key = keyOf(date);
    const value = inRange ? (byDay[key] ?? 0) : 0;
    total += value; if (value > 0) activeDays += 1;
    const cell = element('span', `heatmap-cell${value > 0 ? ` lvl-${heatLevel(value, max)}` : ''}`);
    cell.title = inRange ? `${key} · ${value > 0 ? fmtTokens(value) : 'sin uso'}` : `${key} · futuro`;
    grid.append(cell);
  }
  scroll.append(grid);
  card.append(scroll);
  const legend = element('div', 'heatmap-legend');
  legend.append(element('span', '', `${fmtTokens(total)} · ${activeDays} día${activeDays === 1 ? '' : 's'} con uso`), element('span', 'spacer'), element('span', '', 'Menos'));
  for (const level of [1, 2, 3, 4]) legend.append(element('span', `heatmap-cell lvl-${level}`));
  legend.append(element('span', '', 'Más'));
  card.append(legend);
  root.append(card);
}

export function renderConversationMetrics() {
  const root = $('#metrics-conversation');
  const task = S.selectedTask;
  if (!task) {
    root.replaceChildren();
    root.classList.remove('metrics-enter');
    S.conversationMetricsTaskId = null;
    return;
  }
  const agentMessages = task.messages.filter((message) => message.role !== 'user' && message.role !== 'system');
  if (!agentMessages.some((message) => effectiveUsage(message))) {
    root.replaceChildren();
    root.classList.remove('metrics-enter');
    S.conversationMetricsTaskId = null;
    return;
  }

  const isFirstMount = S.conversationMetricsTaskId !== task.id;
  S.conversationMetricsTaskId = task.id;

  if (isFirstMount) {
    root.replaceChildren();
    root.classList.remove('metrics-enter');
    void root.offsetWidth;
    root.classList.add('metrics-enter');
    root.append(element('h3', 'metrics-title', 'Esta conversación'));
  }

  const totals = sumMessages(task.messages);
  totals.wall = conversationWallClock(task.messages);
  totalsStats(totals, root);

  let detailsSec = root.querySelector('.conversation-metrics-details');
  if (!detailsSec) {
    detailsSec = element('div', 'conversation-metrics-details');
    root.append(detailsSec);
  }

  const ensureBlock = (key, title) => {
    let block = detailsSec.querySelector(`:scope > [data-metrics-block="${key}"]`);
    if (!block) {
      block = element('div', 'metrics-block');
      block.dataset.metricsBlock = key;
      block.append(element('h4', 'metrics-subtitle', title));
      detailsSec.append(block);
    } else {
      const heading = block.querySelector('.metrics-subtitle');
      if (heading && heading.textContent !== title) heading.textContent = title;
    }
    return block;
  };

  const lastWithContext = agentMessages.findLast((message) => effectiveUsage(message)?.contextTokens);
  if (lastWithContext) {
    const usage = effectiveUsage(lastWithContext);
    const block = ensureBlock('context', 'Contexto de la última petición');
    const txt = usage.contextWindow ? `${fmtTokens(usage.contextTokens)} / ${fmtTokens(usage.contextWindow)} (${Math.round(usage.contextTokens / usage.contextWindow * 100)}%)` : `${fmtTokens(usage.contextTokens)} (ventana no reportada)`;
    const fmt = (v) => usage.contextWindow ? `${fmtTokens(v)} / ${fmtTokens(usage.contextWindow)} (${Math.round(v / usage.contextWindow * 100)}%)` : `${fmtTokens(v)} (ventana no reportada)`;
    syncBarRows(block, [{
      key: 'contexto', label: 'contexto', value: usage.contextTokens,
      max: usage.contextWindow || usage.contextTokens, text: txt, rawValue: usage.contextTokens, formatter: fmt,
    }]);
  } else {
    detailsSec.querySelector(':scope > [data-metrics-block="context"]')?.remove();
  }

  const perStage = new Map();
  for (const message of agentMessages) {
    const key = `${S.AGENT_SHORT[message.agent] || 'Agente'} · ${message.stageId || '—'}`;
    perStage.set(key, [...(perStage.get(key) || []), message]);
  }
  const stageBlock = ensureBlock('stages', 'Por etapa / agente');
  const rows = [...perStage].map(([label, messages]) => [label, sumMessages(messages)]);
  const max = Math.max(1, ...rows.map(([, totals]) => totals.total));
  syncBarRows(stageBlock, rows.map(([label, totals]) => {
    const txt = `${fmtTokens(totals.total)} · ${fmtCost(totals.cost)}`;
    return {
      key: label, label, value: totals.total, max, text: txt,
      rawValue: totals.total, formatter: (v) => `${fmtTokens(v)} · ${fmtCost(totals.cost)}`,
    };
  }));

  const replyBlock = ensureBlock('replies', 'Respuesta (tokens totales)');
  const maxMessage = Math.max(1, ...agentMessages.map((message) => {
    const eff = effectiveUsage(message);
    return eff?.totalTokens ?? ((eff?.inputTokens ?? 0) + (eff?.outputTokens ?? 0) + (eff?.cacheReadTokens ?? 0) + (eff?.cacheWriteTokens ?? 0));
  }));
  syncBarRows(replyBlock, agentMessages.map((message, index) => {
    const eff = effectiveUsage(message);
    const total = eff ? (eff.totalTokens ?? ((eff.inputTokens ?? 0) + (eff.outputTokens ?? 0) + (eff.cacheReadTokens ?? 0) + (eff.cacheWriteTokens ?? 0))) : 0;
    const durTxt = eff?.durationMs ? duration(eff.durationMs) : '—';
    const label = `#${index + 1} ${stamp(message.timestamp)}`;
    const txt = eff ? `${fmtTokens(total)} · ${durTxt}` : message.outcome === 'error' ? 'falló' : message.outcome === 'interrupted' ? 'interrumpida' : '—';
    return {
      key: `${message.stageId || 'msg'}:${message.timestamp}:${index}`,
      label, value: total, max: maxMessage, text: txt,
      rawValue: eff ? total : null,
      formatter: eff ? (v) => `${fmtTokens(v)} · ${durTxt}` : null,
    };
  }));
}

export function globalMetricsSignature(metrics) {
  return JSON.stringify({
    total: metrics.total,
    byDay: metrics.byDay,
    byAgent: metrics.byAgent,
    byModel: metrics.byModel,
    byRole: metrics.byRole,
    byStage: metrics.byStage,
    pipeline: metrics.pipeline,
    conversations: (metrics.conversations || []).slice(0, 8).map((entry) => [entry.id || entry.title, entry.totals]),
  });
}

export async function renderGlobalMetrics(force = false) {
  const root = $('#metrics-global');
  if (!force && Date.now() - S.globalMetricsLoadedAt < 3_000) return;
  S.globalMetricsLoadedAt = Date.now();
  try {
    const metrics = await api('/api/metrics');
    const sig = globalMetricsSignature(metrics);
    if (!force && sig === S.globalMetricsSig && root.querySelector('.stat-grid')) return;
    S.globalMetricsSig = sig;

    const hadGrid = !!root.querySelector('.stat-grid');
    if (!hadGrid) {
      root.replaceChildren(element('h3', 'metrics-title', 'Todas las conversaciones'));
    } else if (!root.querySelector('.metrics-title')) {
      root.prepend(element('h3', 'metrics-title', 'Todas las conversaciones'));
    }

    renderHeatmap(metrics.byDay || {});
    const pick = (totals) => ({ messages: totals.messages, input: totals.inputTokens, output: totals.outputTokens, cacheRead: totals.cacheReadTokens, cacheWrite: totals.cacheWriteTokens, reasoning: totals.reasoningTokens, total: totals.totalTokens, cost: totals.costUsd, duration: totals.durationMs, tools: totals.toolCalls });
    totalsStats(pick(metrics.total), root);

    const ensureGlobalBlock = (key, title) => {
      let block = root.querySelector(`:scope > [data-metrics-block="${key}"]`);
      if (!block) {
        block = element('div', 'metrics-block');
        block.dataset.metricsBlock = key;
        block.append(element('h4', 'metrics-subtitle', title));
        root.append(block);
      }
      return block;
    };

    const agentRows = Object.entries(metrics.byAgent).sort((left, right) => (right[1].totalTokens ?? 0) - (left[1].totalTokens ?? 0));
    if (agentRows.length) {
      const block = ensureGlobalBlock('agents', 'Por agente');
      const max = Math.max(1, ...agentRows.map(([, totals]) => totals.totalTokens));
      syncBarRows(block, agentRows.map(([agent, totals]) => {
        const label = S.AGENT_SHORT[agent] || agent;
        const txt = `${fmtTokens(totals.totalTokens)} · ${fmtCost(totals.costUsd)}`;
        return {
          key: agent, label, value: totals.totalTokens, max, text: txt,
          rawValue: totals.totalTokens, formatter: (v) => `${fmtTokens(v)} · ${fmtCost(totals.costUsd)}`,
        };
      }));
    } else {
      root.querySelector(':scope > [data-metrics-block="agents"]')?.remove();
    }

    const modelRows = Object.entries(metrics.byModel).sort((left, right) => (right[1].totalTokens ?? 0) - (left[1].totalTokens ?? 0));
    if (modelRows.length) {
      const block = ensureGlobalBlock('models', 'Por modelo');
      const max = Math.max(1, ...modelRows.map(([, totals]) => totals.totalTokens));
      syncBarRows(block, modelRows.map(([model, totals]) => {
        const txt = `${fmtTokens(totals.totalTokens)} · ${totals.messages} resp.`;
        return {
          key: model, label: model, value: totals.totalTokens, max, text: txt,
          rawValue: totals.totalTokens, formatter: (v) => `${fmtTokens(v)} · ${totals.messages} resp.`,
        };
      }));
    } else {
      root.querySelector(':scope > [data-metrics-block="models"]')?.remove();
    }

    const roleRows = Object.entries(metrics.byStage || metrics.byRole || {}).sort((left, right) => (right[1].totalTokens ?? 0) - (left[1].totalTokens ?? 0));
    if (roleRows.length) {
      const flow = metrics.pipeline || {};
      const perTask = flow.tokensPerCompleted ? ` · ${fmtTokens(flow.tokensPerCompleted)} por tarea completada` : '';
      const block = ensureGlobalBlock('roles', `Por etapa del pipeline (${flow.completed ?? 0}/${flow.tasks ?? 0} completadas · ${flow.correctionRounds ?? 0} rondas de corrección${perTask})`);
      const max = Math.max(1, ...roleRows.map(([, totals]) => totals.totalTokens));
      syncBarRows(block, roleRows.map(([role, totals]) => {
        const txt = `${fmtTokens(totals.totalTokens)} · ${totals.messages} ejec.`;
        return {
          key: role, label: role, value: totals.totalTokens, max, text: txt,
          rawValue: totals.totalTokens, formatter: (v) => `${fmtTokens(v)} · ${totals.messages} ejec.`,
        };
      }));
    } else {
      root.querySelector(':scope > [data-metrics-block="roles"]')?.remove();
    }

    if (metrics.conversations.length) {
      const block = ensureGlobalBlock('top', 'Conversaciones que más consumen');
      const max = Math.max(1, ...metrics.conversations.map((entry) => entry.totals.totalTokens));
      syncBarRows(block, metrics.conversations.slice(0, 8).map((entry) => {
        const txt = `${fmtTokens(entry.totals.totalTokens)} · ${fmtCost(entry.totals.costUsd)}`;
        return {
          key: entry.id || entry.title, label: entry.title, value: entry.totals.totalTokens, max, text: txt,
          rawValue: entry.totals.totalTokens, formatter: (v) => `${fmtTokens(v)} · ${fmtCost(entry.totals.costUsd)}`,
        };
      }));
    } else {
      root.querySelector(':scope > [data-metrics-block="top"]')?.remove();
    }
  } catch (error) {
    S.globalMetricsSig = '';
    root.replaceChildren(element('p', 'empty-copy', `No se pudieron cargar las métricas: ${error.message}`));
  }
}

export function showMetrics(force = false) {
  if (force) {
    S.renderSigs.delete('metrics');
    S.globalMetricsSig = '';
    S.globalMetricsLoadedAt = 0;
  }
  renderConversationMetrics();
  S.renderSigs.set('metrics', safeSignature(metricsSignature));
  void renderGlobalMetrics(force);
}

export function scheduleMetrics() {
  if (S.metricsQueued || S.activeTab !== 'metrics' || $('#drawer').classList.contains('hidden')) return;
  S.metricsQueued = true;
  setTimeout(() => {
    S.metricsQueued = false;
    safely('metrics', () => gated('metrics', safeSignature(metricsSignature), renderConversationMetrics));
    // The heatmap/global totals ride the same token-update flow instead of a fixed poll.
    void renderGlobalMetrics(false);
  }, 1000);
}
