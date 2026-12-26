/** Pure DOM rendering helpers for the PiP Mini-HUD (untrusted text written via textContent only). */
import { modelChip } from '../format.js';
import { providerLogo } from '../brand-logos.js';
import { getActiveLocale, initI18n, t, tPhase } from '../i18n.js';
import { phaseLabel } from '../radar/radar-graph.js';
import { nodeName } from '../radar/radar-model.js';

void initI18n();

const ROLE_LABELS = {
  user: 'Tú',
  assistant: 'Agente',
  thinking_summary: 'Idea',
  tool_event: 'Acción',
  system: 'Sistema',
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatClock(ms) {
  return ms
    ? new Intl.DateTimeFormat(getActiveLocale(), { hour: '2-digit', minute: '2-digit' }).format(new Date(ms))
    : '';
}

export function statusSvg(status) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'ui-icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '13');
  svg.setAttribute('height', '13');
  svg.setAttribute('aria-hidden', 'true');
  const add = (tag, attrs) => {
    const node = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    svg.append(node);
  };
  if (status === 'error' || status === 'waiting_human') {
    add('path', { d: 'M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z' });
    add('line', { x1: '12', y1: '9', x2: '12', y2: '13' });
    add('line', { x1: '12', y1: '17', x2: '12.01', y2: '17' });
  } else if (status === 'working') {
    add('polyline', { points: '22 12 18 12 15 21 9 3 6 12 2 12' });
  } else if (status === 'waiting') {
    add('circle', { cx: '12', cy: '12', r: '9' });
    add('polyline', { points: '12 7 12 12 15 14' });
  } else {
    add('circle', { cx: '12', cy: '12', r: '7' });
  }
  return svg;
}

export function renderTooltip(tip, node, sx, sy) {
  if (!tip) return;
  if (!node) {
    tip.classList.add('hidden');
    return;
  }
  tip.classList.remove('hidden');
  tip.replaceChildren(
    el('strong', '', nodeName(node)),
    el('span', '', [node.phase ? phaseLabel(node.phase) : '', node.subtitle || ''].filter(Boolean).join(' · ')),
  );
  const stage = tip.parentElement?.getBoundingClientRect();
  const box = tip.getBoundingClientRect();
  if (!stage) return;
  tip.style.left = `${Math.round(Math.max(6, Math.min(sx + 10, stage.width - box.width - 6)))}px`;
  tip.style.top = `${Math.round(Math.max(6, Math.min(sy + 10, stage.height - box.height - 6)))}px`;
}

export function renderFeaturedAgent(host, agent) {
  if (!host) return;
  if (!agent) {
    host.replaceChildren(el('div', 'pip-empty-agent', t('pip.noActiveAgents')));
    return;
  }
  const top = el('div', 'pip-featured-top');
  const project = el('strong', 'pip-featured-project', agent.project || t('common.noProject'));
  project.title = agent.project || '';
  const provider = el('span', 'pip-featured-provider', agent.providerLabel || agent.provider);
  const phase = el('span', 'pip-featured-phase', tPhase(agent.phaseLabel || agent.phase, agent.phaseLabel || ''));
  phase.dataset.tone = agent.waitingHuman ? 'waiting_human' : (agent.statusTone || 'idle');
  top.append(providerLogo(agent.provider), project, provider, modelChip(agent.model), phase);

  const taskText = agent.currentAction || agent.title || t('pip.noTaskReported');
  const task = el('div', 'pip-featured-task', taskText);
  task.title = taskText;
  host.replaceChildren(top, task);
}

export function renderFeedList(host, entries, maxLines, prevKey) {
  if (!host || maxLines === 0) return prevKey;
  const recent = entries.slice(-maxLines);
  const key = `${maxLines}|${recent.map((e) => `${e.id}:${e.summary}:${e.status || ''}`).join('|')}`;
  if (key === prevKey && host.childElementCount > 0) return key;

  if (!recent.length) {
    host.replaceChildren(el('div', 'pip-feed-empty', t('pip.noRecentFeed')));
    return key;
  }

  const rows = recent.map((entry) => {
    const kind = entry.role === 'tool_event' ? 'tool' : entry.role === 'user' ? 'user' : 'msg';
    const row = el('div', `pip-feed-row is-${kind}`);
    const copy = el('div', 'pip-feed-copy');
    const whoLabel = entry.role === 'user'
      ? t('pip.role.user')
      : entry.providerLabel || t(`pip.role.${entry.role}`, null, t('pip.role.assistant'));
    const text = el('span', 'pip-feed-text', entry.summary || '');
    text.title = `${entry.project ? `${entry.project} · ` : ''}${entry.summary || ''}`;
    copy.append(el('span', 'pip-feed-who', whoLabel), text);
    row.append(providerLogo(entry.provider), copy, el('time', 'pip-feed-time', formatClock(entry.timestampMs)));
    return row;
  });

  host.replaceChildren(...rows);
  host.scrollTop = host.scrollHeight;
  return key;
}
