/** Rows of the chat: the bubble of the user and the turn of an agent. */
import { modelChip } from '../../format.js';
import { element, icon } from '../../dom.js';
import { t, tPlural } from '../../i18n.js';
import { copyText } from '../../ui.js';
import { agentMark } from '../status/agent-mark.js';
import { elapsed, phaseLabel, providerMeta } from '../radar-graph.js';
import { isRunning } from '../radar-model.js';
import { actionLine, apiLabel, asAction, clock, moreButton, projectName, sessionTitle } from '../radar-feed-rows.js';
import { foldedSteps, toSteps } from './chat-turns.js';
import { fold, stepNode, workSummary } from './chat-steps.js';

const LONG_REQUEST = 900;

function copyButton(text) {
  const btn = element('button', 'msg-action');
  btn.type = 'button';
  btn.title = t('common.copy');
  btn.setAttribute('aria-label', t('common.copy'));
  btn.append(icon('copy'));
  btn.onclick = () => void copyText(text, btn);
  return btn;
}

/** With every agent mixed, the name of the conversation is the way into it. */
function titleButton(session, sessionId, view) {
  const pick = element('button', 'chat-title', sessionTitle(session));
  pick.type = 'button';
  pick.title = t('feed.onlyThis');
  pick.onclick = () => view.onPick(sessionId);
  return pick;
}

function userRow(row, session, view) {
  const [ev] = row.events;
  const full = view.open.has(ev.id);
  const text = (full && view.full.get(ev.id)) || ev.content;
  const long = text.length > LONG_REQUEST;
  const box = element('article', 'message user');
  const meta = element('div', 'message-meta user-meta');
  if (view.mixed) meta.append(titleButton(session, row.sessionId, view));
  meta.append(clock(ev), element('strong', '', t('common.you')));
  const bubble = element('div', 'user-bubble');
  const body = element('div', `feed-body${long && !full ? ' is-clamped' : ''}`, text);
  bubble.append(body);
  if (ev.isTruncated || long || full) bubble.append(moreButton(ev, full, view));
  const note = view.notes.get(ev.id);
  if (note) bubble.append(element('p', 'feed-note', note));
  const tools = element('div', 'message-tools');
  tools.append(copyButton(text));
  box.append(meta, bubble, tools);
  return box;
}

/** What the agent does now, in one line. What it left in the background is told apart. */
function currentStep(row, session, view) {
  const last = row.events[row.events.length - 1];
  const action = last?.role === 'tool_event' ? asAction(last) : null;
  if (action?.status === 'running' && isRunning(action)) return actionLine(action);
  return phaseLabel(view.phaseOf(row.sessionId) || 'thinking');
}

function sinceClock(ms) {
  const time = element('span', 'chat-elapsed', elapsed(Date.now() - ms));
  time.dataset.since = String(ms);
  return time;
}

/** Commands that go on although the agent already does something else, or has answered. */
function backgroundBox(row) {
  const box = element('section', 'chat-background');
  box.dataset.key = 'background';
  const title = element('p', 'chat-background-title', tPlural('feed.backgroundCommands', row.background.length));
  const list = element('ul', 'chat-background-list');
  for (const ev of row.background) {
    const action = asAction(ev);
    const item = element('li', 'chat-background-item');
    item.dataset.key = ev.id;
    const text = element('span', 'step-now', actionLine(action));
    text.title = action.commandSummary || '';
    item.append(element('span', 'step-spinner'), text, sinceClock(ev.timestamp));
    list.append(item);
  }
  box.append(title, list);
  return box;
}

function turnRow(row, session, view) {
  const provider = session?.provider || row.events[0]?.provider;
  const box = element('article', `message agent${row.live ? ' is-live' : ''}`);
  const meta = element('div', 'message-meta');
  const model = row.events.findLast((e) => e.metadata?.model)?.metadata.model || session?.model;
  meta.append(
    agentMark(session?.radarSessionId || row.sessionId, provider, { live: row.live, helper: Boolean(session?.parentSessionId) }),
    element('strong', '', providerMeta(provider).label),
    modelChip(model),
  );
  const facts = [session?.apiProvider && apiLabel(session.apiProvider), session?.parentSessionId && t('feed.subagentBranch')];
  if (view.mixed) {
    meta.append(titleButton(session, row.sessionId, view));
    facts.push(projectName(session?.workspace));
  }
  meta.append(element('span', 'chat-facts', facts.filter(Boolean).join(' · ')));
  if (row.live) meta.append(element('span', 'live-badge', t('feed.working')));
  box.append(meta);

  const bubble = element('div', 'agent-bubble');
  const list = element('div', 'steps');
  const steps = toSteps(row.events);
  const folded = foldedSteps(steps, row.live);
  if (folded) {
    const hidden = steps.slice(0, folded);
    const summary = workSummary(hidden.flatMap((s) => s.events));
    if (row.startedAt) summary.push(element('span', 'step-state', elapsed(row.endedAt - row.startedAt)));
    list.append(fold({ key: `${row.key}:work`, className: 'step-group step-turn', summaryClass: 'step-group-summary' }, summary, view, (turn) => {
      const inner = element('div', 'step-turn-list');
      for (const step of hidden) inner.append(stepNode(step, view));
      turn.append(inner);
    }));
  }
  steps.slice(folded).forEach((step, i, rest) => {
    const isLast = i === rest.length - 1;
    list.append(stepNode(step, view, { live: row.live && isLast, final: !row.live && step.kind === 'text' }));
  });
  bubble.append(list);
  if (row.live) {
    const now = element('div', 'message-step');
    now.dataset.key = 'now';
    now.append(element('span', 'step-spinner'), element('span', 'step-now', currentStep(row, session, view)));
    if (row.startedAt) now.append(sinceClock(row.startedAt));
    bubble.append(now);
  } else {
    const answer = steps.findLast((s) => s.kind === 'text')?.events[0];
    const foot = element('div', 'message-footer');
    if (row.events.length) foot.append(clock(row.events[row.events.length - 1]));
    if (answer) {
      const tools = element('div', 'message-tools');
      tools.append(copyButton(view.full.get(answer.id) ?? answer.content));
      foot.append(tools);
    }
    bubble.append(foot);
  }
  if (row.background?.length) bubble.append(backgroundBox(row));
  box.append(bubble);
  return box;
}

/** For `FeedRowList`: how a row is made and what makes it change. */
export const chatRows = {
  inPlace: () => true,
  version: (row, session, view) => [
    view.mixed, view.touched.get(row.key) || 0, sessionTitle(session), session?.workspace, session?.model,
    row.live && currentStep(row, session, view), row.live, row.background?.map((e) => e.id).join(),
    ...row.events.map((e) => {
      const tool = e.metadata?.tool;
      return `${e.id}:${e.content.length}:${tool?.status || ''}:${tool?.endedAtMs || ''}:${e.metadata?.mcpProgress?.progress ?? ''}:${view.typed.get(e.id) ?? ''}`;
    }),
  ].join('|'),
  build: (row, session, view) => {
    const node = row.role === 'user' ? userRow(row, session, view) : turnRow(row, session, view);
    node.dataset.key = row.key;
    if (session?.parentSessionId) node.dataset.subagent = 'true';
    return node;
  },
};
