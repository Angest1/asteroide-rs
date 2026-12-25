/** Rows of the live chat. Every text of an agent is untrusted, so it is only written as text nodes. */
import { element, icon } from '../dom.js';
import { renderMarkdown } from '../markdown.js';
import { providerLogo } from '../brand-logos.js';
import { elapsed, providerMeta } from './radar-graph.js';
import { actionIcon, eventAction } from './radar-icons.js';
import { ago, actionTarget, commandPurpose, isRunning, preview, shortCommand } from './radar-model.js';

const LONG_REQUEST = 900;
const API_LABEL = { deepseek: 'DeepSeek', openrouter: 'OpenRouter' };

export const apiLabel = (id) => API_LABEL[id] || id;
export const projectName = (path) => String(path || '').split(/[\\/]/).filter(Boolean).pop() || 'Sin proyecto';
export const sessionTitle = (s) => s?.title || `Conversación en ${projectName(s?.workspace)}`;

export function clock(ev) {
  const at = new Date(ev.timestamp);
  const node = element('time', 'feed-time', at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
  node.dateTime = at.toISOString();
  node.title = `${at.toLocaleString()}${ev.metadata?.approximateTime ? ' (hora aproximada: el proveedor no la guarda)' : ''}`;
  return node;
}

/** What changes the look of a block. While it stays the same, its element is kept. */
export function blockVersion(block, session, view) {
  const parts = block.events.map((e) => {
    const tool = e.metadata?.tool;
    return `${e.id}:${e.content.length}:${tool?.status || ''}:${tool?.endedAtMs || ''}:${view.open.has(e.id)}:${view.notes.get(e.id) || ''}`;
  });
  return [sessionTitle(session), session?.workspace, ...parts].join('|');
}

export function buildBlock(block, session, view) {
  const row = element('article', `feed-block feed-${block.role}`);
  row.dataset.key = block.key;
  // Every block says who speaks and where, so none depends on the one above.
  row.append(buildHead(block.events[0], session, view));
  const ev = block.events[0];
  if (block.role === 'tool_event') row.append(buildTools(block.events));
  else if (block.role === 'thinking_summary') row.append(buildThought(ev, view));
  else row.append(buildMessage(ev, view));
  return row;
}

function buildHead(ev, session, view) {
  const head = element('header', 'feed-head');
  const meta = providerMeta(session?.provider || ev.provider);
  const pick = element('button', 'feed-head-title', sessionTitle(session));
  pick.type = 'button';
  pick.title = 'Ver solo esta conversación';
  pick.onclick = () => view.onPick(ev.sessionId);
  const facts = [
    meta.label,
    session?.apiProvider && API_LABEL[session.apiProvider],
    session?.parentSessionId && 'Subagente',
    projectName(session?.workspace),
    ev.metadata?.model,
  ];
  head.append(providerLogo(session?.provider || ev.provider), pick, element('span', 'feed-head-facts', facts.filter(Boolean).join(' · ')));
  return head;
}

/** Text of a message. With `view.whole` nothing is cut and there is no foot. */
export function buildMessage(ev, view) {
  const box = element('div', 'feed-message');
  const full = view.whole || view.open.has(ev.id);
  const text = (full && view.full.get(ev.id)) || ev.content;
  const body = element('div', 'feed-body');
  const rich = ev.role === 'assistant' || ev.role === 'thinking_summary';
  if (rich) {
    body.classList.add('markdown');
    body.append(renderMarkdown(text));
    // The feed is read-only: a block of code can be copied, never written to the project.
    for (const apply of body.querySelectorAll('.code-apply')) apply.remove();
  } else {
    body.textContent = text;
  }
  const long = !rich && text.length > LONG_REQUEST;
  if (long && !full) body.classList.add('is-clamped');
  box.append(body);
  if (view.whole) return box;

  const foot = element('div', 'feed-foot');
  if (ev.isTruncated || long || full) foot.append(moreButton(ev, full, view));
  foot.append(clock(ev));
  box.append(foot);
  const note = view.notes.get(ev.id);
  if (note) {
    const message = element('p', 'feed-note', note);
    message.setAttribute('role', 'status');
    box.append(message);
  }
  return box;
}

function moreButton(ev, full, view) {
  const size = ev.isTruncated && ev.fullBytes ? ` (${Math.ceil(ev.fullBytes / 1024)} KB)` : '';
  const more = element('button', 'feed-more', full ? 'Ver menos' : `Ver más${size}`);
  more.type = 'button';
  more.setAttribute('aria-expanded', String(full));
  more.onclick = () => void view.onExpand(ev, more);
  return more;
}

/** A disclosure that writes its content the first time it opens. */
function disclosure(className, summary, fill) {
  const box = element('details', className);
  const head = element('summary', 'feed-summary');
  head.append(...summary, icon('chevron-right', 'feed-chevron'));
  box.append(head);
  box.addEventListener('toggle', () => {
    if (box.open && !box.querySelector('.feed-details')) {
      const body = element('div', 'feed-details');
      fill(body);
      box.append(body);
    }
  });
  return box;
}

function buildThought(ev, view) {
  const first = element('span', 'feed-summary-text', preview(ev.content.replace(/[*#`]/g, '').replace(/\s+/g, ' ').trim(), 160));
  return disclosure('feed-thought', [actionIcon('brain'), element('strong', '', 'Pensamiento'), first], (body) => {
    body.append(buildMessage(ev, view));
  });
}

/** One line about a call: what a command is for, or else the command, the file or the tool. */
export function actionLine(action) {
  const connector = /^mcp__(.+?)__(.+)$/.exec(action.toolName || '');
  if (connector && !action.commandSummary && !action.targetPath) return `${connector[2]} (${connector[1]})`.replaceAll('_', ' ');
  return commandPurpose(action) || (action.commandSummary ? shortCommand(action.commandSummary) : projectName(actionTarget(action)));
}

/** The names the rest of the radar uses for an action, so icons and verbs are the same everywhere. */
export function asAction(ev) {
  const tool = ev.metadata?.tool || {};
  return {
    toolName: tool.name,
    commandSummary: tool.command,
    detailRedacted: ev.content,
    targetPath: tool.target,
    fileAction: tool.action,
    status: tool.status,
    timestampMs: ev.timestamp,
    endedAtMs: tool.endedAtMs,
  };
}

export function toolState(action) {
  if (isRunning(action)) return 'en curso';
  const took = action.endedAtMs ? action.endedAtMs - action.timestampMs : 0;
  return took >= 1000 ? elapsed(took) : '';
}

export function badge(action) {
  const { icon: name, tone } = eventAction(action);
  const box = element('span', `radar-event-icon ops-act-${tone}`);
  box.append(actionIcon(name));
  return box;
}

function buildTools(events) {
  const actions = events.map(asAction);
  const last = actions[actions.length - 1];
  const failed = actions.filter((a) => a.status === 'error').length;
  const label = events.length === 1 ? eventAction(last).label : `${events.length} acciones`;
  const state = [failed && events.length > 1 ? `${failed} con error` : '', toolState(last)].filter(Boolean).join(' · ');
  const summary = [badge(last), element('strong', '', label), element('span', `feed-summary-text${commandPurpose(last) ? '' : ' radar-mono'}`, actionLine(last))];
  if (state) summary.push(element('span', `feed-state${failed ? ' tone-del' : ''}`, state));
  const box = disclosure('feed-tools', summary, (body) => {
    const list = element('ul', 'feed-tool-list');
    events.forEach((ev, i) => list.append(toolLine(ev, actions[i])));
    body.append(list);
  });
  box.classList.toggle('is-running', isRunning(last));
  return box;
}

function toolLine(ev, action) {
  const line = element('li', 'feed-tool');
  const head = element('div', 'feed-tool-head');
  const facts = [action.toolName, toolState(action)].filter(Boolean).join(' · ');
  head.append(badge(action), element('strong', '', eventAction(action).label), element('span', 'muted', facts), clock(ev));
  line.append(head);
  if (action.detailRedacted) line.append(element('div', 'feed-tool-purpose', action.detailRedacted));
  const target = action.commandSummary || action.targetPath;
  if (target) line.append(element('div', 'radar-mono feed-tool-target', target));
  return line;
}

/** Entry of the list of conversations. */
export function sessionButton(session, selected, onPick) {
  const btn = element('button', `feed-session${selected ? ' selected' : ''}`);
  btn.type = 'button';
  btn.dataset.key = session.id;
  btn.setAttribute('aria-pressed', String(selected));
  const facts = [
    ago(session.lastActivityMs),
    session.parentSessionId && 'Subagente',
    API_LABEL[session.apiProvider],
    projectName(session.workspace),
  ];
  const text = element('span', 'feed-session-text');
  text.append(element('strong', 'radar-clip', sessionTitle(session)), element('small', 'muted radar-clip', facts.filter(Boolean).join(' · ')));
  btn.append(providerLogo(session.provider), text);
  btn.title = `${providerMeta(session.provider).label}: ${sessionTitle(session)}`;
  btn.onclick = () => onPick(session.id);
  return btn;
}
