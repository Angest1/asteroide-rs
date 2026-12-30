import { commandTitle } from '../command-title.js';
import { t } from '../i18n.js';

/**
 * Single adapter between the Radar API and the views.
 * The API names a session `{ id, currentPhase, totalEvents, lastActivityMs }`; the views share the
 * names of the events (`sessionId`, `phase`, …), so both are given here and nowhere else.
 */
export function normalizeSnapshot(snap) {
  const sessions = (snap?.sessions || []).map(normalizeSession);
  // The graph node of an agent carries its model too, for the views that only get nodes.
  const models = new Map(sessions.map((s) => [`sess:${s.id}`, s.model]));
  const nodes = snap?.nodes?.map((n) => (models.get(n.id) ? { ...n, model: models.get(n.id) } : n));
  return { ...snap, sessions, ...(nodes && { nodes }) };
}

/** The same snapshot with the plan of each agent in its node; an agent without steps keeps its node. */
export function withPlans(snap, plans) {
  if (!plans?.length || !snap?.nodes) return snap;
  const byNode = new Map(plans.filter((p) => p.steps.length).map((p) => [`sess:${p.sessionId}`, p]));
  return { ...snap, nodes: snap.nodes.map((n) => (byNode.has(n.id) ? { ...n, plan: byNode.get(n.id) } : n)) };
}

export function normalizeSession(s) {
  return { ...s, sessionId: s.id, phase: s.currentPhase, eventCount: s.totalEvents, lastSeenMs: s.lastActivityMs };
}

/** Graph id of a file: the server compares paths in lowercase and with `/`. */
export function fileNodeId(path) {
  return `file:${fileKey(path)}`;
}

export function fileKey(path) {
  return String(path || '').trim().replaceAll('\\', '/').toLowerCase();
}

/** `{ path, seenMs }` in the order they are shown everywhere: the oldest on the left, the latest on the right. */
export function oldestFirst(images) {
  const latest = new Map();
  for (const img of images) {
    const key = fileKey(img.path);
    const known = latest.get(key);
    if (!known || (img.seenMs || 0) > (known.seenMs || 0)) latest.set(key, img);
  }
  return [...latest.values()].sort((a, b) => (a.seenMs || 0) - (b.seenMs || 0));
}

export function isRunning(ev) {
  return (ev.status === 'running' || ev.status === 'background') && !ev.endedAtMs;
}

const IMAGE_TARGET = /\.(png|jpe?g|gif|webp|bmp|ico|avif|tiff?|svg|heic)$/i;

/** Tool names of the providers, grouped by what they do. The first match wins. */
const TOOL_KINDS = [
  ['mcp', /^mcp(__|[._-])/i],
  ['web', /web|fetch|browser|navigate|url/i],
  ['image', /image|screenshot|picture/i],
  ['skill', /skill/i],
  ['subagent', /agent|^task$|spawn|delegate/i],
  ['plan', /todo|plan|task/i],
  ['question', /ask|question|approval|elicit/i],
  ['search', /grep|glob|search|find/i],
];

/** Kind of an event: decides its icon and its verb. */
export function actionKind(ev) {
  if (ev.kind === 'error') return 'error';
  if (ev.commandSummary) return ev.status === 'background' && isRunning(ev) ? 'background' : 'command';
  if (ev.targetPath) {
    const action = ev.fileAction || 'read';
    return action === 'read' && IMAGE_TARGET.test(ev.targetPath) ? 'image' : action;
  }
  if (ev.kind === 'turn_completed') return ['interrupted', 'error'].includes(ev.status) ? ev.status : 'turn';
  if (ev.kind === 'session_started') return 'request';
  if (ev.kind === 'subagent_spawn') return 'subagent';
  if (ev.toolName) return TOOL_KINDS.find(([, pattern]) => pattern.test(ev.toolName))?.[0] || 'tool';
  return 'think';
}

/** Verb of an event: what the agent does with its target. */
export function actionLabel(ev) {
  return t(`action.${actionKind(ev)}`, null, t('action.file'));
}

/**
 * Start of a long text. A list shows two lines of it, but the page would lay out every one of its
 * thousands of characters, and that stalls the animations on each refresh.
 */
export function preview(text, max = 300) {
  const s = String(text || '');
  return s.length > max ? `${s.slice(0, max).trimEnd()}…` : s;
}

export function actionTarget(ev) {
  return preview(ev.commandSummary || ev.targetPath || ev.toolName || ev.title);
}

/** What an agent does now. The server gives a code when it is not the text of a tool. */
export function actionNow(session) {
  const now = session?.currentAction || '';
  return now === 'waiting_subagent' ? t('phase.waiting_subagent') : now;
}

/** The server cuts the label of a command node; its id keeps the whole command. */
export function commandText(node) {
  const id = String(node?.id || '');
  const at = id.indexOf('::');
  return (at >= 0 && id.slice(at + 2)) || node?.label || '';
}

/** Name of a node: a command is named by what the agent says it is for, when it says it. */
export function nodeName(node) {
  return node.kind === 'command' ? node.detail || commandTitle(commandText(node)) : node.label;
}

/** Purpose of a command. For a file, its detail is only an addition. */
export function commandPurpose(ev) {
  return (ev.commandSummary && ev.detailRedacted) || '';
}

/** How long ago, in the short form used across the radar. */
export function ago(ms) {
  const diff = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diff < 5) return t('common.now');
  const time = diff < 60 ? `${diff} s` : diff < 3600 ? `${Math.floor(diff / 60)} min` : diff < 86400 ? `${Math.floor(diff / 3600)} h` : `${Math.floor(diff / 86400)} d`;
  return t('common.ago', { time });
}

/** One line of a command without the folder change it starts with, which hides the useful part. */
export function shortCommand(text) {
  const line = String(text || '').replace(/\s+/g, ' ').trim();
  return preview(line.replace(/^cd ("[^"]*"|'[^']*'|[^\s;&]+) ?(;|&&) ?/, '') || line);
}
