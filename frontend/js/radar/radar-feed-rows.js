/** Pieces shared by both chats. Every text of an agent is untrusted, so it is only written as text nodes. */
import { element } from '../dom.js';
import { t } from '../i18n.js';
import { renderMarkdown } from '../markdown.js';
import { elapsed } from './radar-graph.js';
import { actionIcon, eventAction } from './radar-icons.js';
import { actionTarget, commandPurpose, isRunning, preview, shortCommand } from './radar-model.js';

const LONG_REQUEST = 900;
const API_LABEL = { deepseek: 'DeepSeek', openrouter: 'OpenRouter' };

export const apiLabel = (id) => API_LABEL[id] || id;
export const projectName = (path) => String(path || '').split(/[\\/]/).filter(Boolean).pop() || t('feed.noProject');
export const sessionTitle = (s) => s?.title || t('feed.conversationIn', { project: projectName(s?.workspace) });

export function clock(ev) {
  const at = new Date(ev.timestamp);
  const node = element('time', 'feed-time', at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
  node.dateTime = at.toISOString();
  node.title = `${at.toLocaleString()}${ev.metadata?.approximateTime ? ` (${t('feed.approxTime')})` : ''}`;
  return node;
}

/** Text of a message. With `view.whole` nothing is cut and there is no foot. */
export function buildMessage(ev, view) {
  const box = element('div', 'feed-message');
  const full = view.whole || view.open.has(ev.id);
  const raw = (full && view.full.get(ev.id)) || ev.content;
  // A note of the provider arrives as a code of the catalog.
  const text = ev.role === 'system' ? t(`feed.milestone.${raw}`, null, raw) : raw;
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

export function moreButton(ev, full, view) {
  const size = ev.isTruncated && ev.fullBytes ? ` (${Math.ceil(ev.fullBytes / 1024)} KB)` : '';
  const more = element('button', 'feed-more', full ? t('common.showLess') : `${t('common.showMore')}${size}`);
  more.type = 'button';
  more.setAttribute('aria-expanded', String(full));
  more.onclick = () => void view.onExpand(ev, more);
  return more;
}

/** Split a path into muted parent prefix + file/element name, matching the graph cards. */
export function pathDisplayParts(rawPath) {
  const raw = String(rawPath || '').replaceAll('\\', '/').replace(/\/+$/, '');
  const parts = raw.split('/').filter(Boolean);
  if (parts.length >= 2) {
    const parent = parts[parts.length - 2];
    const file = parts[parts.length - 1];
    if (parent && !/^[a-zA-Z]:$/.test(parent)) return { prefix: `${parent}/`, name: file };
  }
  return { prefix: '', name: parts[parts.length - 1] || raw };
}

/** One line about a call: what a command is for, or else the command, the file (with parent/) or the MCP tool. */
export function actionLine(action) {
  const connector = /^mcp__(.+?)__(.+)$/.exec(action.toolName || '');
  if (connector && !action.commandSummary && !action.targetPath) {
    return `${connector[1]}/${connector[2].replaceAll('_', ' ')}`;
  }
  const purpose = commandPurpose(action);
  if (purpose) return purpose;
  if (action.commandSummary) return shortCommand(action.commandSummary);
  const { prefix, name } = pathDisplayParts(actionTarget(action));
  return `${prefix}${name}`;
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

/** The command as a node of the graph, which is how the right panel shows it. */
export function commandNode(ev, session) {
  const action = asAction(ev);
  const running = isRunning(action);
  return {
    id: `cmd:${session?.radarSessionId || session?.id || ev.sessionId}::${action.commandSummary}`,
    kind: 'command',
    label: action.commandSummary,
    detail: action.detailRedacted || '',
    provider: ev.provider,
    phase: action.status === 'error' ? 'error' : 'running_command',
    running,
    active: running,
    lastActivityMs: running ? action.timestampMs : action.endedAtMs || action.timestampMs,
  };
}

export function toolState(action) {
  if (isRunning(action)) return t(action.status === 'background' ? 'feed.inBackground' : 'feed.running');
  const took = action.endedAtMs ? action.endedAtMs - action.timestampMs : 0;
  return took >= 1000 ? elapsed(took) : '';
}

export function badge(action) {
  const { icon: name, tone } = eventAction(action);
  const box = element('span', `radar-event-icon ops-act-${tone}`);
  box.append(actionIcon(name));
  return box;
}
