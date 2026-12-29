/**
 * One icon per kind of action, file and node, for the DOM and the canvases.
 * 24x24 stroke glyphs written as path data so `Path2D` can draw the same shapes.
 * Shapes follow Feather/Lucide (MIT/ISC).
 */
import { t } from '../i18n.js';
import { actionKind, actionLabel, isRunning } from './radar-model.js';

const PATHS = {
  terminal: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z M7 9l3 3-3 3 M13 15h4',
  'terminal-bg': 'M4 8h11a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z M7 8V5a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-4 M6 12l2.5 2L6 16 M11 16h2',
  file: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6',
  'file-code': 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M10 12.5 8 15l2 2.5 M14 12.5l2 2.5-2 2.5',
  'file-text': 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M8 13h8 M8 17h8',
  'file-cog': 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M10 12c-1 0-1 1-1 1.5S9 15 8 15c1 0 1 1 1 1.5s0 1.5 1 1.5 M14 12c1 0 1 1 1 1.5s0 1.5 1 1.5c-1 0-1 1-1 1.5s0 1.5-1 1.5',
  image: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z M8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z M21 15l-5-5L5 21',
  pencil: 'M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z M15 5l4 4',
  'file-plus': 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M12 18v-6 M9 15h6',
  trash: 'M3 6h18 M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6 M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2 M10 11v6 M14 11v6',
  search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z M21 21l-4.35-4.35',
  globe: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z M2 12h20 M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z',
  bot: 'M6 8h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z M12 8V4 M9 4h3 M2 14h2 M20 14h2 M9 13v2 M15 13v2',
  message: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
  brain: 'M9.5 2A2.5 2.5 0 0 1 12 4.5v15a2.5 2.5 0 0 1-4.96.44 2.5 2.5 0 0 1-2.96-3.08 3 3 0 0 1-.34-5.58 2.5 2.5 0 0 1 1.32-4.24 2.5 2.5 0 0 1 4.44-2.54z M14.5 2A2.5 2.5 0 0 0 12 4.5v15a2.5 2.5 0 0 0 4.96.44 2.5 2.5 0 0 0 2.96-3.08 3 3 0 0 0 .34-5.58 2.5 2.5 0 0 0-1.32-4.24 2.5 2.5 0 0 0-4.44-2.54z',
  'check-circle': 'M22 11.08V12a10 10 0 1 1-5.93-9.14 M22 4 12 14.01l-3-3',
  pause: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z M10 9v6 M14 9v6',
  alert: 'M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z M12 9v4 M12 17h.01',
  checklist: 'M3 6l2 2 3-3 M3 15l2 2 3-3 M12 6h9 M12 12h9 M12 18h9',
  help: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3 M12 17h.01',
  plug: 'M12 22v-5 M9 8V2 M15 8V2 M18 8v4a6 6 0 0 1-12 0V8z',
  sparkles: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z M19 16v5 M16.5 18.5h5',
  wrench: 'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z',
  folder: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z',
  compass: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z M16.24 7.76l-2.12 6.36-6.36 2.12 2.12-6.36z',
  activity: 'M22 12h-4l-3 9L9 3l-3 9H2',
  layers: 'M12 2 2 7l10 5 10-5z M2 17l10 5 10-5 M2 12l10 5 10-5',
  clock: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z M12 6v6l4 2',
  gauge: 'M12 14l4-4 M3.34 19a10 10 0 1 1 17.32 0',
  database: 'M12 8c4.97 0 9-1.34 9-3s-4.03-3-9-3-9 1.34-9 3 4.03 3 9 3z M3 5v14c0 1.66 4.03 3 9 3s9-1.34 9-3V5 M3 12c0 1.66 4.03 3 9 3s9-1.34 9-3',
  dollar: 'M12 2v20 M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6',
  hourglass: 'M5 22h14 M5 2h14 M17 22v-4.17a2 2 0 0 0-.59-1.42L12 12l-4.41 4.41A2 2 0 0 0 7 17.83V22 M7 2v4.17a2 2 0 0 0 .59 1.42L12 12l4.41-4.41A2 2 0 0 0 17 6.17V2',
  'x-circle': 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z M15 9l-6 6 M9 9l6 6',
  calendar: 'M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z M16 2v4 M8 2v4 M3 10h18',
};

/** Icon and tone of each kind of action. The tone is a CSS class and a palette key. */
const ACTION = {
  command: ['terminal', 'exec'],
  background: ['terminal-bg', 'exec'],
  read: ['file', 'read'],
  image: ['image', 'read'],
  edit: ['pencil', 'write'],
  write: ['file-plus', 'write'],
  delete: ['trash', 'del'],
  search: ['search', 'read'],
  web: ['globe', 'read'],
  subagent: ['bot', 'tool'],
  request: ['message', 'tool'],
  turn: ['check-circle', 'write'],
  interrupted: ['pause', 'exec'],
  error: ['alert', 'del'],
  plan: ['checklist', 'plan'],
  question: ['help', 'exec'],
  mcp: ['plug', 'tool'],
  skill: ['sparkles', 'tool'],
  tool: ['wrench', 'tool'],
  think: ['brain', 'think'],
};

const PHASE_ICON = {
  thinking: 'brain',
  exploring: 'compass',
  planning: 'checklist',
  editing: 'pencil',
  running_command: 'terminal',
  reviewing: 'search',
  waiting_input: 'help',
  idle: 'pause',
  error: 'alert',
};

export function phaseIcon(phase) {
  return PHASE_ICON[phase] || 'pause';
}

const IMAGE_FILE = /\.(png|jpe?g|gif|webp|bmp|ico|avif|tiff?|svg|heic)$/i;
const CODE_FILE = /\.(rs|[cm]?[jt]sx?|py|go|java|kt|swift|c|h|cc|cpp|hpp|cs|rb|php|sh|ps1|sql|html?|s?css|vue|svelte|lua|dart)$/i;
const DOC_FILE = /\.(md|mdx|txt|rst|adoc|pdf|docx?|log|csv)$/i;
const CONFIG_FILE = /\.(json[c5]?|toml|ya?ml|xml|ini|env|lock|conf|cfg)$/i;

export function isImagePath(path) {
  return IMAGE_FILE.test(String(path || ''));
}

export function fileIcon(path) {
  const name = String(path || '');
  if (IMAGE_FILE.test(name)) return 'image';
  if (CODE_FILE.test(name)) return 'file-code';
  if (CONFIG_FILE.test(name)) return 'file-cog';
  if (DOC_FILE.test(name)) return 'file-text';
  return 'file';
}

/** `{ kind, icon, tone, label }` of an event. */
export function eventAction(ev) {
  const kind = actionKind(ev);
  const [icon, tone] = ACTION[kind] || ACTION.tool;
  const label = actionLabel(ev);
  const failed = ev.status === 'error';
  return {
    kind,
    icon: kind === 'read' ? fileIcon(ev.targetPath) : icon,
    tone: failed ? 'del' : tone,
    label: failed ? t('action.failed', { label }) : label,
  };
}

/** Icon and tone of a graph node. `ops` is the set of edge kinds that reach it. */
export function nodeAction(node, ops) {
  if (node.kind === 'workspace') return { icon: 'folder', tone: 'tool' };
  if (node.kind === 'command') return { icon: node.background ? 'terminal-bg' : 'terminal', tone: 'exec' };
  const path = node.fullPath || node.label;
  if (node.collision) return { icon: 'alert', tone: 'del' };
  if (ops?.has('delete')) return { icon: 'trash', tone: 'del' };
  if (ops?.has('edit')) return { icon: isImagePath(path) ? 'image' : 'pencil', tone: 'write' };
  if (ops?.has('write')) return { icon: isImagePath(path) ? 'image' : 'file-plus', tone: 'write' };
  if (ops?.has('search') && !ops.has('read')) return { icon: 'search', tone: 'read' };
  return { icon: fileIcon(path), tone: 'read' };
}

/** Edge kinds that reach each node. */
export function nodeOps(edges) {
  const map = new Map();
  for (const e of edges || []) {
    if (!map.has(e.target)) map.set(e.target, new Set());
    map.get(e.target).add(e.kind);
  }
  return map;
}

export function toneColor(tone, pal) {
  return { exec: pal.exec, read: pal.read, write: pal.write, del: pal.del, think: pal.think, plan: pal.plan }[tone] || pal.accent;
}

export function actionIcon(name, className = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', `radar-icon${className ? ` ${className}` : ''}`);
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', PATHS[name] || PATHS.wrench);
  svg.append(path);
  return svg;
}

/** Icon and verb together: the meaning never depends on the color alone. */
export function actionTag(ev) {
  const action = eventAction(ev);
  const tag = document.createElement('span');
  tag.className = `ops-action-tag ops-act-${action.tone}${isRunning(ev) ? ' is-running' : ''}`;
  tag.append(actionIcon(action.icon), document.createTextNode(action.label));
  return tag;
}

const paths = new Map();

/** Draws an icon centered at (cx, cy). */
export function drawIcon(ctx, name, cx, cy, size, color) {
  let path = paths.get(name);
  if (!path) {
    path = new Path2D(PATHS[name] || PATHS.wrench);
    paths.set(name, path);
  }
  ctx.save();
  ctx.translate(cx - size / 2, cy - size / 2);
  ctx.scale(size / 24, size / 24);
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.setLineDash([]);
  ctx.stroke(path);
  ctx.restore();
}
