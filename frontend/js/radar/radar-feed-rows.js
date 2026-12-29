/** Rows of the live chat. Every text of an agent is untrusted, so it is only written as text nodes. */
import { modelChip } from '../format.js';
import { element, icon } from '../dom.js';
import { t } from '../i18n.js';
import { renderMarkdown } from '../markdown.js';
import { agentMark } from './status/agent-mark.js';
import { elapsed, providerMeta } from './radar-graph.js';
import { actionIcon, eventAction } from './radar-icons.js';
import { ago, actionTarget, commandPurpose, isRunning, preview, shortCommand } from './radar-model.js';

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

/** What changes the look of a block. While it stays the same, its element is kept. */
export function blockVersion(block, session, view) {
  const parts = block.events.map((e) => {
    const tool = e.metadata?.tool;
    const prog = e.metadata?.mcpProgress;
    return `${e.id}:${e.content.length}:${tool?.status || ''}:${tool?.endedAtMs || ''}:${prog?.progress ?? ''}:${e.metadata?.milestone || ''}:${view.open.has(e.id)}:${view.notes.get(e.id) || ''}`;
  });
  return [sessionTitle(session), session?.workspace, session?.model, ...parts].join('|');
}

export function buildBlock(block, session, view) {
  const ev = block.events[0];
  if (block.role === 'system' && ev?.metadata?.milestone) {
    return buildMilestoneDivider(ev);
  }
  const row = element('article', `feed-block feed-${block.role}`);
  row.dataset.key = block.key;
  if (session?.parentSessionId || ev?.metadata?.parentSessionId) {
    row.dataset.subagent = 'true';
  }
  row.append(buildHead(ev, session, view));
  if (block.role === 'tool_event') row.append(buildTools(block.events, view));
  else if (block.role === 'thinking_summary') row.append(buildThought(ev, view));
  else row.append(buildMessage(ev, view));
  return row;
}

function buildMilestoneDivider(ev) {
  const code = ev.metadata.milestone;
  const wrap = element('div', 'feed-milestone');
  wrap.dataset.key = ev.id;
  wrap.dataset.milestone = code;
  wrap.setAttribute('role', 'separator');
  const label = t(`feed.milestone.${code}`, null, code);
  const detail = ev.content && ev.content !== code ? ` · ${preview(ev.content, 80)}` : '';
  const pill = element('span', 'feed-milestone-label', `${label}${detail}`);
  pill.append(' ', clock(ev));
  wrap.append(pill);
  return wrap;
}

function buildHead(ev, session, view) {
  const head = element('header', 'feed-head');
  const meta = providerMeta(session?.provider || ev.provider);
  const pick = element('button', 'feed-head-title', sessionTitle(session));
  pick.type = 'button';
  pick.title = t('feed.onlyThis');
  pick.onclick = () => view.onPick(ev.sessionId);
  const facts = [
    meta.label,
    session?.apiProvider && API_LABEL[session.apiProvider],
    session?.parentSessionId && t('feed.subagentBranch'),
    projectName(session?.workspace),
  ];
  head.append(agentMark(session?.radarSessionId || ev.sessionId, session?.provider || ev.provider, { helper: Boolean(session?.parentSessionId) }), pick, modelChip(ev.metadata?.model || session?.model), element('span', 'feed-head-facts', facts.filter(Boolean).join(' · ')));
  return head;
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

function moreButton(ev, full, view) {
  const size = ev.isTruncated && ev.fullBytes ? ` (${Math.ceil(ev.fullBytes / 1024)} KB)` : '';
  const more = element('button', 'feed-more', full ? t('common.showLess') : `${t('common.showMore')}${size}`);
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
  return disclosure('feed-thought', [actionIcon('brain'), element('strong', '', t('feed.thought')), first], (body) => {
    body.append(buildMessage(ev, view));
  });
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

/** Render an action target with a muted prefix span (parent/, server/, or $), matching the graph. */
function buildActionTargetSpan(action, className) {
  const span = element('span', className);
  const connector = /^mcp__(.+?)__(.+)$/.exec(action.toolName || '');
  if (connector && !action.commandSummary && !action.targetPath) {
    span.append(element('span', 'feed-path-prefix', `${connector[1]}/`), connector[2].replaceAll('_', ' '));
    return span;
  }
  const purpose = commandPurpose(action);
  if (purpose) {
    span.textContent = purpose;
    return span;
  }
  if (action.commandSummary) {
    span.append(element('span', 'feed-path-prefix', '$ '), shortCommand(action.commandSummary));
    return span;
  }
  const { prefix, name } = pathDisplayParts(actionTarget(action));
  if (prefix) span.append(element('span', 'feed-path-prefix', prefix));
  span.append(name);
  return span;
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
  if (isRunning(action)) return t('feed.running');
  const took = action.endedAtMs ? action.endedAtMs - action.timestampMs : 0;
  return took >= 1000 ? elapsed(took) : '';
}

export function badge(action) {
  const { icon: name, tone } = eventAction(action);
  const box = element('span', `radar-event-icon ops-act-${tone}`);
  box.append(actionIcon(name));
  return box;
}

function buildTools(events, view) {
  const actions = events.map(asAction);
  const last = actions[actions.length - 1];
  const failed = actions.filter((a) => a.status === 'error').length;
  const label = events.length === 1 ? eventAction(last).label : t('feed.actionsCount', { count: events.length });
  const state = [failed && events.length > 1 ? t('feed.withError', { count: failed }) : '', toolState(last)].filter(Boolean).join(' · ');
  const summary = [
    badge(last),
    element('strong', '', label),
    buildActionTargetSpan(last, `feed-summary-text${commandPurpose(last) ? '' : ' radar-mono'}`),
  ];
  if (state) summary.push(element('span', `feed-state${failed ? ' tone-del' : ''}`, state));
  const box = disclosure('feed-tools', summary, (body) => {
    const list = element('ul', 'feed-tool-list');
    events.forEach((ev, i) => list.append(toolLine(ev, actions[i], view)));
    body.append(list);
  });
  box.classList.toggle('is-running', isRunning(last));
  const prog = [...events].reverse().find((e) => e.metadata?.mcpProgress)?.metadata?.mcpProgress;
  if (prog) {
    const wrap = element('div', 'feed-mcp-progress');
    const ratio = prog.total && prog.total > 0 ? Math.max(0.04, Math.min(1, prog.progress / prog.total)) : 0.35;
    const track = element('div', 'feed-mcp-track');
    const fill = element('div', 'feed-mcp-fill');
    fill.style.transform = `scaleX(${ratio.toFixed(3)})`;
    track.append(fill);
    const caption = [
      t('feed.mcpProgress'),
      prog.total ? t('feed.mcpProgressPct', { progress: Math.round(prog.progress), total: Math.round(prog.total) }) : String(Math.round(prog.progress)),
      prog.message || '',
    ].filter(Boolean).join(' · ');
    wrap.append(track, element('small', 'muted', caption));
    box.append(wrap);
  }
  return box;
}

function toolLine(ev, action, view) {
  const line = element('li', 'feed-tool');
  const head = element('div', 'feed-tool-head');
  const facts = [action.toolName, toolState(action)].filter(Boolean).join(' · ');
  head.append(badge(action), element('strong', '', eventAction(action).label), element('span', 'muted', facts), clock(ev));
  line.append(head);
  if (action.detailRedacted) line.append(element('div', 'feed-tool-purpose', action.detailRedacted));
  const target = action.commandSummary || action.targetPath;
  if (target) {
    if (action.commandSummary) {
      const row = element('div', 'radar-mono feed-tool-target');
      row.append(element('span', 'feed-path-prefix', '$ '), action.commandSummary);
      line.append(row);
    } else if (view?.onOpenFile) {
      const btn = element('button', 'radar-mono feed-tool-target is-clickable');
      btn.type = 'button';
      const { prefix, name } = pathDisplayParts(target);
      if (prefix) btn.append(element('span', 'feed-path-prefix', prefix));
      btn.append(name);
      btn.title = `${t('inspector.openFile')}: ${target}`;
      btn.onclick = () => view.onOpenFile(target, { preferDiff: action.fileAction === 'edit' || action.fileAction === 'write' });
      line.append(btn);
    } else {
      const row = element('div', 'radar-mono feed-tool-target');
      const { prefix, name } = pathDisplayParts(target);
      if (prefix) row.append(element('span', 'feed-path-prefix', prefix));
      row.append(name);
      row.title = target;
      line.append(row);
    }
  }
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
    session.parentSessionId && t('feed.subagentBranch'),
    API_LABEL[session.apiProvider],
    projectName(session.workspace),
  ];
  const text = element('span', 'feed-session-text');
  text.append(element('strong', 'radar-clip', sessionTitle(session)), element('small', 'muted radar-clip', facts.filter(Boolean).join(' · ')));
  const chip = modelChip(session.model);
  if (chip) text.append(chip);
  btn.append(agentMark(session.radarSessionId || session.id, session.provider, { live: true, helper: Boolean(session.parentSessionId) }), text);
  btn.title = `${providerMeta(session.provider).label}: ${sessionTitle(session)}`;
  btn.onclick = () => onPick(session.id);
  return btn;
}
