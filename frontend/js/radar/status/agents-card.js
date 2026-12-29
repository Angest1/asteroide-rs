/** Who is working, on what, for how long, and the steps of the plan it already wrote. */
import { element, icon } from '../../dom.js';
import { fmtTokens, modelLabel } from '../../format.js';
import { t, tPlural } from '../../i18n.js';
import { originLabel, phaseLabel, providerMeta } from '../radar-graph.js';
import { actionIcon } from '../radar-icons.js';
import { actionNow, preview } from '../radar-model.js';
import { action } from './limits-card.js';
import { segments } from './segments.js';
import { shortSpan } from './limits-model.js';
import { assignTraits } from './agent-traits.js';
import { imageStrip } from './image-strip.js';
import { mascot } from './mascot.js';

const RECENT_MS = 30 * 60_000;
export const MAX_AGENTS = 12;
const STEP_ICON = { completed: 'check', in_progress: 'circle-dot', pending: 'circle' };

const WAITING = ['waiting_human', 'waiting_input'];

/** The agent stopped and only a person can make it go on. */
export const needsYou = (s) => Boolean(s.active && (s.waitingHuman || WAITING.includes(s.phase)));

export const waitingCount = (snapshot) => (snapshot?.sessions || []).filter(needsYou).length;

const folder = (path) => String(path || '').split(/[\\/]/).filter(Boolean).pop() || '';

/** Turns while something is going on. The words beside it say what. */
function spinner() {
  const node = element('span', 'agent-spin');
  node.setAttribute('aria-hidden', 'true');
  return node;
}

function stepList(plan, active) {
  const more = element('details', 'agent-steps');
  more.dataset.key = 'steps';
  more.append(element('summary', '', t('agents.steps')));
  const list = element('ol', '');
  for (const step of plan.steps) {
    const item = element('li', `is-${step.state}`);
    item.append(
      active && step.state === 'in_progress' ? spinner() : icon(STEP_ICON[step.state]),
      element('span', 'sr-only', t(`agents.step.${step.state}`)),
      element('span', '', step.text),
    );
    list.append(item);
  }
  more.append(list);
  return more;
}

function agentCard(s, { plan, images, trait, onFocusNode, onOpenFile }) {
  const waits = needsYou(s);
  const card = element('article', `agent-card${s.active ? '' : ' is-idle'}${waits ? ' needs-you' : ''}`);
  card.dataset.key = `agent:${s.id}`;
  card.dataset.provider = s.provider;

  const stage = element('div', 'agent-stage');
  stage.append(mascot(s.provider, s.phase, s.active, trait));
  const who = element('div', 'agent-who');
  const name = element('span', 'agent-name', providerMeta(s.provider).label);
  const time = element('small', 'agent-time', shortSpan(Date.now() - (s.active ? s.startedAtMs : s.lastSeenMs)));
  time.title = s.active ? t('agents.since', { time: time.textContent }) : t('limits.ago', { time: time.textContent });
  if (!s.active) time.textContent = time.title;
  who.append(name, time);
  const title = element('button', 'agent-title', s.title);
  title.type = 'button';
  title.title = s.title;
  title.onclick = () => onFocusNode(`sess:${s.id}`);
  const phase = [phaseLabel(s.active ? s.phase : 'idle'), modelLabel(s.model), originLabel(s.origin)].filter(Boolean).join(' · ');
  const head = element('div', 'agent-head');
  head.append(who, title);
  if (waits) {
    const call = element('span', 'agent-call');
    call.dataset.key = 'call';
    call.append(actionIcon('alert'), element('span', '', t('agents.needsYou')));
    head.append(call);
  } else {
    const line = element('small', 'agent-phase', phase);
    // Like the line of what it does: another phase comes in, its letters do not just change.
    line.dataset.key = `phase:${phase}`;
    head.append(line);
  }
  card.append(stage, head);

  const current = plan?.steps.find((step) => step.state === 'in_progress');
  const doing = current?.text || (s.active && s.currentAction ? preview(actionNow(s), 160) : '');
  const body = element('div', 'agent-body');
  if (doing) {
    const line = element('div', 'agent-doing');
    // The key makes a new step come in instead of just changing its letters.
    line.dataset.key = `doing:${doing}`;
    if (s.active && !waits) line.append(spinner());
    line.append(element('span', '', doing));
    line.title = doing;
    body.append(line);
  }
  if (plan) {
    const total = plan.steps.length;
    body.append(segments(plan.steps.map((step) => ({ state: step.state, name: step.text })), t('agents.progress', { done: plan.done, total })));
  }
  const facts = [folder(s.workspacePath)];
  if (s.usage) facts.push(t('agents.tokens', { n: fmtTokens(s.usage.totalTokens) }));
  if (s.active && plan?.etaMs) facts.push(t('agents.eta', { time: shortSpan(plan.etaMs) }));
  body.append(element('small', 'agent-facts', facts.filter(Boolean).join(' · ')));
  if (images?.length) body.append(imageStrip(images, onOpenFile));
  if (plan) body.append(stepList(plan, s.active && !waits));
  card.append(body);
  return card;
}

/** Sources that are here but turned off: without this, their silence would look like rest. */
function pausedNote(snapshot, onSettings) {
  const names = (snapshot?.sources || []).filter((s) => s.detected && !s.enabled).map((s) => providerMeta(s.provider).label);
  if (!names.length) return [];
  const note = element('div', 'limit-plugin');
  note.dataset.key = 'paused';
  note.append(element('span', '', t('agents.paused', { names: names.join(', ') })), action(t('agents.openSources'), onSettings));
  return [note];
}

/** Agents of the tab. The ones at work keep their place while they work: only a change of state moves a card. */
export function recentAgents(snapshot) {
  const now = Date.now();
  const once = new Map((snapshot?.sessions || []).map((s) => [s.id, s]));
  return [...once.values()]
    .filter((s) => s.active || now - s.lastSeenMs < RECENT_MS)
    .sort((a, b) => Number(needsYou(b)) - Number(needsYou(a)) || Number(b.active) - Number(a.active)
      || (a.active ? b.startedAtMs - a.startedAtMs : b.lastSeenMs - a.lastSeenMs) || a.id.localeCompare(b.id));
}

export function agentNodes({ snapshot, plans, images, onFocusNode, onOpenFile, onSettings }) {
  const steps = new Map((plans || []).map((p) => [p.sessionId, p]));
  const list = recentAgents(snapshot);
  const paused = pausedNote(snapshot, onSettings);
  if (!list.length) return [element('p', 'muted', t('agents.none')), ...paused];
  const shown = list.slice(0, MAX_AGENTS);
  const traits = assignTraits(shown);
  const seen = Map.groupBy(images || [], (img) => img.sessionId);
  const out = shown.map((s, i) => {
    const card = agentCard(s, { plan: steps.get(s.id), images: seen.get(s.id), trait: traits.get(s.id), onFocusNode, onOpenFile });
    card.style.setProperty('--i', String(i));
    return card;
  });
  if (list.length > MAX_AGENTS) out.push(element('small', 'muted', tPlural('agents.others', list.length - MAX_AGENTS)));
  return [...out, ...paused];
}

export const activeCount = (snapshot) => (snapshot?.sessions || []).filter((s) => s.active).length;
