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
import { agentMark } from './agent-mark.js';
import { assignTraits } from './agent-traits.js';
import { agentTree } from './agent-tree.js';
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

/** How long it works, or how long ago it stopped. */
function timeOf(s) {
  const time = shortSpan(Date.now() - (s.active ? s.startedAtMs : s.lastSeenMs));
  return element('small', 'agent-time', s.active ? time : t('limits.ago', { time }));
}

function callForYou() {
  const call = element('span', 'agent-call');
  call.dataset.key = 'call';
  call.append(actionIcon('alert'), element('span', '', t('agents.needsYou')));
  return call;
}

const phaseText = (s) => [phaseLabel(s.active ? s.phase : 'idle'), modelLabel(s.model), originLabel(s.origin)].filter(Boolean).join(' · ');

function agentCard(s, { plan, images, trait, onFocusNode, onOpenFile }) {
  const waits = needsYou(s);
  const card = element('article', `agent-card${s.active ? '' : ' is-idle'}${waits ? ' needs-you' : ''}`);
  card.dataset.key = `agent:${s.id}`;
  card.dataset.provider = s.provider;

  const stage = element('div', 'agent-stage');
  stage.append(mascot(s.provider, s.phase, s.active, trait));
  const who = element('div', 'agent-who');
  const name = element('span', 'agent-name', providerMeta(s.provider).label);
  who.append(name, timeOf(s));
  const title = element('button', 'agent-title', s.title);
  title.type = 'button';
  title.title = t('agents.showInGraph');
  title.onclick = () => onFocusNode(`sess:${s.id}`);
  const phase = phaseText(s);
  const head = element('div', 'agent-head');
  head.append(who, title);
  if (waits) {
    head.append(callForYou());
  } else {
    const line = element('small', 'agent-phase', phase);
    // Like the line of what it does: another phase comes in, its letters do not just change.
    line.dataset.key = `phase:${phase}`;
    head.append(line);
  }
  card.append(stage, head, agentBody(s, { plan, images, onOpenFile }));
  return card;
}

/** What it does, its plan, its figures and its images. */
function agentBody(s, { plan, images, onOpenFile }) {
  const waits = needsYou(s);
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
  return body;
}

/** An agent that another one launched: one line, that opens the rest of its card. */
function helperRow(s, opts) {
  const item = element('li', `agent-sub${s.active ? '' : ' is-idle'}${needsYou(s) ? ' needs-you' : ''}`);
  item.dataset.key = `sub:${s.id}`;
  item.dataset.provider = s.provider;
  const more = element('details', 'agent-more');
  more.dataset.key = 'more';
  const head = element('summary', 'agent-sub-head');
  const state = needsYou(s) ? callForYou() : element('small', 'agent-phase', s.active ? phaseLabel(s.phase) : '');
  head.append(agentMark(s.id, s.provider, { live: true, helper: true }), element('span', 'agent-sub-title', s.title), state, timeOf(s));
  const show = element('button', 'radar-chip agent-show', t('agents.showInGraph'));
  show.type = 'button';
  show.onclick = () => opts.onFocusNode(`sess:${s.id}`);
  const full = element('div', 'agent-sub-more');
  full.append(element('strong', 'agent-sub-name', s.title), element('small', 'agent-phase', `${providerMeta(s.provider).label} · ${phaseText(s)}`), agentBody(s, opts), show);
  more.append(head, full);
  item.append(more);
  return item;
}

function helperList(sessions, optsOf, name) {
  const list = element('ul', 'agent-subs');
  list.setAttribute('aria-label', name);
  list.append(...sessions.map((s) => helperRow(s, optsOf(s))));
  return list;
}

/** The orchestrator with the agents it launched hanging from it. */
function agentGroup({ root, working, finished }, optsOf) {
  const group = element('div', 'agent-group');
  group.dataset.key = `group:${root.id}`;
  group.append(agentCard(root, optsOf(root)));
  const name = t('agents.helpers', { title: root.title });
  if (working.length || finished.length) {
    const list = helperList(working, optsOf, name);
    list.dataset.key = 'subs';
    if (finished.length) {
      const item = element('li', 'agent-sub agent-done');
      item.dataset.key = 'done';
      const more = element('details', 'agent-more');
      more.dataset.key = 'more';
      const head = element('summary', 'agent-sub-head');
      head.append(icon('check'), element('span', 'agent-sub-title', tPlural('agents.finished', finished.length)));
      more.append(head, helperList(finished, optsOf, head.textContent));
      item.append(more);
      list.append(item);
    }
    group.append(list);
  }
  return group;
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
  const groups = agentTree(list, snapshot.sessions, needsYou);
  const shown = groups.slice(0, MAX_AGENTS);
  const traits = assignTraits(shown.map((g) => g.root));
  const seen = Map.groupBy(images || [], (img) => img.sessionId);
  const optsOf = (s) => ({ plan: steps.get(s.id), images: seen.get(s.id), trait: traits.get(s.id), onFocusNode, onOpenFile });
  const out = shown.map((group, i) => {
    const card = agentGroup(group, optsOf);
    card.style.setProperty('--i', String(i));
    return card;
  });
  const left = groups.slice(MAX_AGENTS).reduce((n, g) => n + 1 + g.working.length + g.finished.length, 0);
  if (left) out.push(element('small', 'muted', tPlural('agents.others', left)));
  return [...out, ...paused];
}

export const activeCount = (snapshot) => (snapshot?.sessions || []).filter((s) => s.active).length;
