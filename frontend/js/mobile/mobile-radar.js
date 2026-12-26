/**
 * Mobile Radar tab renderer (SRP: KPI strip, project groups, active agent cards, waiting_human alert, skeleton & empty states).
 */
import { modelChip } from '../format.js';
import { t, tPhase } from '../i18n.js';

const PROVIDER_LOGOS = {
  claude: '/vendor/lobe/claudecode-color.svg',
  codex: '/vendor/lobe/codex-color.svg',
  antigravity: '/vendor/lobe/antigravity-color.svg',
  gemini_cli: '/vendor/lobe/geminicli-color.svg',
  copilot: '/vendor/lobe/githubcopilot.svg',
  cursor: '/vendor/lobe/cursor.svg',
  opencode: '/vendor/lobe/opencode.svg',
  orchestrator: '/icon.svg',
};

const PHASE_LABELS = {
  thinking: 'Pensando',
  exploring: 'Explorando',
  planning: 'Planificando',
  editing: 'Editando',
  running_command: 'Ejecutando',
  reviewing: 'Revisando',
  waiting_input: 'En espera',
  idle: 'Inactivo',
  error: 'Error',
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

export function providerLogoPath(provider) {
  return PROVIDER_LOGOS[provider] || '/icon.svg';
}

export function formatRelativeTime(ms) {
  if (!ms) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 15) return 'Ahora';
  if (diffSec < 60) return `Hace ${diffSec} s`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `Hace ${mins} min`;
  const hrs = Math.floor(mins / 60);
  return `Hace ${hrs} h`;
}

export function renderRadarSkeleton(summaryNode, listNode) {
  summaryNode.replaceChildren();
  for (let i = 0; i < 3; i += 1) {
    const kpi = el('div', 'm-kpi');
    kpi.append(el('div', 'm-skeleton-line w-40'), el('div', 'm-skeleton-line w-65'));
    summaryNode.append(kpi);
  }
  listNode.replaceChildren();
  for (let i = 0; i < 3; i += 1) {
    const card = el('div', 'm-skeleton-card');
    card.append(
      el('div', 'm-skeleton-line w-40'),
      el('div', 'm-skeleton-line w-85'),
      el('div', 'm-skeleton-line w-65'),
    );
    listNode.append(card);
  }
}

export function renderRadarView(summaryNode, listNode, radar) {
  if (!radar) {
    renderRadarSkeleton(summaryNode, listNode);
    return;
  }

  const kpis = [
    { value: String(radar.activeSessions ?? 0), label: t('mobile.kpiActive') },
    { value: String((radar.projects || []).length), label: t('mobile.kpiProjects') },
    { value: String(radar.waitingHumanCount ?? 0), label: t('mobile.kpiWaitingHuman'), warn: (radar.waitingHumanCount ?? 0) > 0 },
    { value: String(radar.collisionCount ?? 0), label: t('mobile.kpiCollisions'), warn: (radar.collisionCount ?? 0) > 0 },
  ];
  summaryNode.replaceChildren(...kpis.map((item) => {
    const box = el('div', `m-kpi${item.warn ? ' is-warn' : ''}`);
    box.append(el('span', 'm-kpi-value', item.value), el('span', 'm-kpi-label', item.label));
    return box;
  }));

  const projects = radar.projects || [];
  if (!projects.length) {
    const empty = el('div', 'm-empty');
    empty.append(
      el('strong', '', t('mobile.emptyTitle')),
      el('span', '', t('mobile.emptyDesc')),
    );
    listNode.replaceChildren(empty);
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const project of projects) {
    const group = el('section', 'm-project-group');
    const head = el('div', 'm-project-head');
    head.append(
      el('h2', 'm-project-name', project.name),
      el(
        'span',
        'm-project-meta',
        project.activeCount > 0
          ? `${project.activeCount} activo${project.activeCount === 1 ? '' : 's'}`
          : `${project.agents.length} reciente${project.agents.length === 1 ? '' : 's'}`,
      ),
    );
    group.append(head);

    for (const agent of project.agents || []) {
      const card = el('article', 'm-agent-card');
      card.dataset.active = String(Boolean(agent.active));

      const top = el('div', 'm-agent-top');
      const identity = el('div', 'm-agent-identity');
      const logo = document.createElement('img');
      logo.className = 'm-provider-logo';
      logo.src = providerLogoPath(agent.provider);
      logo.alt = agent.providerName || agent.provider;
      logo.width = 18;
      logo.height = 18;
      identity.append(logo, el('span', 'm-agent-provider', agent.providerName || agent.provider), modelChip(agent.model));

      const phaseLabel = agent.waitingHuman
        ? t('mobile.waitingHumanTag')
        : tPhase(agent.phase, PHASE_LABELS[agent.phase] || 'Activo');
      const phaseBadge = el('span', `m-agent-phase${agent.waitingHuman ? ' is-waiting-human' : ''}`, phaseLabel);
      top.append(identity, phaseBadge);
      card.append(top);

      if (agent.title) {
        card.append(el('p', 'm-agent-title', agent.title));
      }
      const focusLine = agent.currentFile || agent.currentTask || agent.activeTool;
      if (focusLine) {
        card.append(el('p', 'm-agent-file', focusLine));
      }

      const foot = el('div', 'm-agent-foot');
      foot.append(
        el('span', '', formatRelativeTime(agent.lastActivityMs)),
      );
      card.append(foot);
      group.append(card);
    }

    fragment.append(group);
  }
  listNode.replaceChildren(fragment);
}
