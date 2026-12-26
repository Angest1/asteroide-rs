/**
 * Side panel of the Radar: what every agent does now, detail of the selected item,
 * keyboard list of the graph, and observed sources.
 */
import { element } from '../dom.js';
import { fmtTokens, modelChip, modelLabel } from '../format.js';
import { t } from '../i18n.js';
import { providerLogo } from '../brand-logos.js';
import { elapsed, originLabel, phaseLabel, providerMeta } from './radar-graph.js';
import { actionIcon, eventAction, nodeAction, nodeOps, phaseIcon } from './radar-icons.js';
import { eventSections, forgetExpanded, listSection, titled, toCards, unique } from './radar-ins-cards.js';
import { morph } from './radar-morph.js';
import { actionTarget, commandPurpose, commandText, fileKey, isRunning, nodeName, preview } from './radar-model.js';

const eventKey = (ev) => `ev:${ev.sessionId}:${ev.timestampMs}:${ev.callId || ev.targetPath || ev.commandSummary || ev.toolName || ev.kind}`;

const kindLabel = (kind) => t(`graph.kind.${kind}`, {}, kind || '');
const edgeLabel = (kind) => t(`graph.edge.${kind}`, {}, kind || '');

function relTime(ms) {
  const diff = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diff < 5) return 'ahora';
  if (diff < 60) return `hace ${diff} s`;
  if (diff < 3600) return `hace ${Math.floor(diff / 60)} min`;
  if (diff < 86400) return `hace ${Math.floor(diff / 3600)} h`;
  return `hace ${Math.floor(diff / 86400)} d`;
}

function shortName(path) {
  return String(path || '').split(/[\\/]/).filter(Boolean).pop() || path || '';
}

/** Provider logo with its name: the text keeps the contrast of the theme. */
export function providerTag(provider, extra = '', model = '') {
  const meta = providerMeta(provider);
  const tag = element('span', 'radar-provider-tag');
  tag.append(providerLogo(provider), element('span', '', extra ? `${meta.label} · ${extra}` : meta.label), modelChip(model));
  return tag;
}

export function renderInspectorContent(container, ctx) {
  // The panel is updated in place: the reader keeps their place and focus, and new rows slide in.
  const view = `${ctx.tab}:${ctx.selectedNode?.id || ''}`;
  const out = document.createDocumentFragment();
  // «Ver todo» opens a list where it is.
  if (container.dataset.view !== view) forgetExpanded();
  draw(out, { ...ctx, redraw: () => renderInspectorContent(container, ctx) });
  const nodes = ctx.tab === 'sources' ? unique([...out.childNodes]) : toCards([...out.childNodes]);
  if (container.dataset.view !== view) {
    container.dataset.view = view;
    container.replaceChildren(...nodes);
  } else {
    morph(container, nodes);
  }
}

function draw(out, ctx) {
  const { tab, snapshot, selectedNode } = ctx;
  if (!snapshot) out.append(element('p', 'muted', 'Cargando actividad…'));
  else if (tab === 'sources') drawSources(out, ctx);
  else if (tab === 'nodes') drawNodeList(out, ctx);
  else if (selectedNode?.kind === 'session' || selectedNode?.kind === 'subagent') drawSession(out, ctx);
  else if (selectedNode) drawNode(out, ctx);
  else drawOverview(out, ctx);
}

function drawOverview(out, { snapshot, onFocusNode, redraw }) {
  if (snapshot.collisions?.length) {
    out.append(titled('alert', `Colisiones (${snapshot.collisions.length})`));
    for (const c of snapshot.collisions) {
      out.append(listButton(`file:${c.filePath}`, shortName(c.filePath), `${c.providers.map((p) => providerMeta(p).label).join(' y ')} · ${relTime(c.lastTouchMs)}`, onFocusNode, false, 'alert', 'del'));
    }
  }

  const active = (snapshot.sessions || []).filter((s) => s.active);
  if (active.length) {
    out.append(titled('bot', `Trabajando ahora (${active.length})`));
    for (const s of active) out.append(sessionCard(s, snapshot, onFocusNode));
  }

  const events = (snapshot.recentEvents || []).filter((ev) => ev.kind !== 'phase_changed');
  if (!events.length) {
    out.append(titled('activity', 'Actividad reciente'), element('p', 'muted', 'No hay actividad en este periodo.'));
    return;
  }
  eventSections(out, events.slice(0, 80), { row: (ev) => eventRow(ev, true), max: 5, redraw });
}

function sessionCard(s, snapshot, onFocusNode) {
  const btn = element('button', 'radar-node-list-btn');
  btn.type = 'button';
  btn.dataset.key = `sess:${s.id}`;
  const parent = snapshot.sessions.find((p) => p.id === s.parentSessionId);
  btn.append(
    providerTag(s.provider, [phaseLabel(s.phase), originLabel(s.origin)].filter(Boolean).join(' · '), s.model),
    element('strong', 'radar-clip', s.title),
  );
  if (s.currentAction) btn.append(element('span', 'radar-clip-2', preview(s.currentAction)));
  const facts = [shortName(s.workspacePath)];
  if (parent) facts.push(`delegado por «${parent.title}»`);
  if (s.usage) facts.push(`${fmtTokens(s.usage.totalTokens)} tokens`);
  btn.append(element('small', 'muted', facts.filter(Boolean).join(' · ')));
  btn.onclick = () => onFocusNode(`sess:${s.id}`);
  return btn;
}

function eventRow(ev, withAgent) {
  const row = element('div', 'radar-event-row');
  row.dataset.key = eventKey(ev);
  const running = isRunning(ev);
  const action = eventAction(ev);
  const top = element('div', 'radar-card-row');
  const time = running
    ? `en curso · ${elapsed(Date.now() - ev.timestampMs)}`
    : ev.endedAtMs && ev.endedAtMs - ev.timestampMs >= 1000
      ? `${relTime(ev.endedAtMs)} · duró ${elapsed(ev.endedAtMs - ev.timestampMs)}`
      : relTime(ev.timestampMs);
  const verb = element('strong', `radar-event-verb${running ? ' is-running' : ''}`);
  const badge = element('span', `radar-event-icon ops-act-${action.tone}`);
  badge.append(actionIcon(action.icon));
  verb.append(badge, action.label);
  top.append(verb, element('small', 'muted', time));
  row.append(top);
  const purpose = commandPurpose(ev);
  if (purpose) row.append(element('div', '', purpose));
  const target = actionTarget(ev);
  if (target) row.append(element('div', ev.title && !ev.targetPath && !ev.commandSummary ? '' : 'radar-mono', target));
  if (ev.detailRedacted && !purpose) row.append(element('small', 'muted', ev.detailRedacted));
  if (withAgent) row.append(providerTag(ev.provider, shortName(ev.workspacePath), ev.model));
  return row;
}

function listButton(id, title, note, onFocusNode, selected = false, iconName = '', tone = 'tool') {
  const btn = element('button', `radar-node-list-btn${selected ? ' selected' : ''}`);
  btn.type = 'button';
  btn.dataset.key = id;
  const head = element('strong', 'radar-list-title');
  if (iconName) head.append(actionIcon(iconName, `tone-${tone}`));
  head.append(element('span', 'radar-clip-2', title));
  btn.append(head, element('small', 'muted radar-clip-2', note));
  btn.onclick = () => onFocusNode(id);
  return btn;
}

function factList(rows) {
  const dl = element('dl', 'radar-facts');
  for (const [name, value] of rows) {
    if (!value) continue;
    dl.append(element('dt', '', name), element('dd', '', value));
  }
  return dl;
}

function drawSession(out, { selectedNode, snapshot, sessionDetail, sessionError, onFocusNode, onOpenChat, redraw }) {
  const id = selectedNode.id.replace(/^sess:/, '');
  const live = snapshot.sessions.find((s) => s.id === id);
  const detail = sessionDetail?.session?.id === id ? sessionDetail : null;
  const s = live || detail?.session;
  if (!s) {
    out.append(element('p', 'muted', sessionError ? 'No se pudo cargar este agente. Vuelve a seleccionarlo.' : 'Cargando agente…'));
    return;
  }
  out.append(providerTag(s.provider, [live?.active ? phaseLabel(s.phase) : 'Sin actividad ahora', originLabel(s.origin)].filter(Boolean).join(' · '), s.model));
  out.append(element('h3', 'radar-detail-title', s.title));
  if (s.lastActivityMs > Date.now() - 86_400_000) {
    const chat = element('button', 'radar-chip radar-open-chat');
    chat.type = 'button';
    chat.dataset.key = 'open-chat';
    chat.append(actionIcon('message'), 'Ver conversación');
    chat.onclick = () => onOpenChat(s.id);
    out.append(chat);
  }
  if (live?.active && s.currentAction) {
    const now = element('div', 'radar-card');
    const label = element('small', 'muted radar-event-verb');
    label.append(actionIcon(phaseIcon(s.phase)), 'Ahora');
    const current = element('div', 'radar-mono', s.currentAction);
    current.dataset.flash = '';
    now.append(label, current);
    out.append(now);
  }
  out.append(factList([
    ['Carpeta', s.workspacePath],
    ['Modelo', s.model],
    ['Proceso', s.pid ? `${s.pid}${s.processAlive === false ? ' (terminado)' : ''}` : ''],
    ['Inicio', new Date(s.startedAtMs).toLocaleString()],
  ]));

  const parent = snapshot.sessions.find((p) => p.id === s.parentSessionId);
  if (parent) out.append(element('small', 'muted', 'Lo lanzó'), listButton(`sess:${parent.id}`, parent.title, modelLabel(parent.model) || providerMeta(parent.provider).label, onFocusNode, false, 'bot'));
  const children = snapshot.sessions.filter((c) => c.parentSessionId === s.id);
  if (children.length) {
    out.append(titled('bot', `Agentes delegados (${children.length})`));
    for (const c of children) out.append(listButton(`sess:${c.id}`, c.title, [modelLabel(c.model) || providerMeta(c.provider).label, phaseLabel(c.phase)].join(' · '), onFocusNode, false, phaseIcon(c.phase)));
  }

  out.append(titled('layers', 'Tokens'));
  out.append(s.usage ? usageBlock(s.usage) : element('p', 'muted', s.provider === 'cursor' ? 'Cursor no guarda contadores en este equipo.' : 'Todavía no hay contadores de esta sesión.'));

  if (!detail) {
    out.append(element('p', 'muted', sessionError ? 'No se pudo cargar el historial de este agente.' : 'Cargando historial…'));
    return;
  }
  if (detail.fileTouches?.length) {
    const items = detail.fileTouches.slice(0, 80).map((ft) => () => {
      const row = element('div', 'radar-event-row');
      row.dataset.key = `ft:${fileKey(ft.filePath)}:${ft.action}`;
      const action = nodeAction({ kind: 'file', label: ft.filePath, fullPath: ft.filePath }, new Set([ft.action]));
      const path = element('div', 'radar-event-verb');
      path.append(actionIcon(action.icon, `tone-${action.tone}`), element('span', 'radar-mono', ft.filePath));
      row.append(path, element('small', 'muted', `${edgeLabel(ft.action)} ×${ft.touchCount} · ${relTime(ft.lastSeenMs)}`));
      return row;
    });
    listSection(out, { iconName: 'file', title: 'Archivos', items, max: 8, redraw });
  }
  const events = (detail.events || []).filter((ev) => ev.kind !== 'phase_changed');
  if (!events.length) out.append(titled('clock', 'Historial'), element('p', 'muted', 'Sin acciones registradas.'));
  // The files are already above, one row for each.
  eventSections(out, events.slice(0, 120), { row: (ev) => eventRow(ev, false), max: 8, skip: detail.fileTouches?.length ? ['Archivos'] : [], redraw });
}

function usageBlock(u) {
  const box = element('div', 'radar-usage');
  box.append(factList([
    ['Total', fmtTokens(u.totalTokens)],
    ['Entrada nueva', fmtTokens(u.inputTokens)],
    ['Caché escrita', u.cacheWriteTokens ? fmtTokens(u.cacheWriteTokens) : ''],
    ['Salida', fmtTokens(u.outputTokens)],
    ['Caché leída (aparte)', fmtTokens(u.cacheReadTokens)],
    ['Contexto actual', u.contextWindow ? `${fmtTokens(u.contextTokens)} de ${fmtTokens(u.contextWindow)}` : fmtTokens(u.contextTokens)],
  ]));
  if (u.contextWindow) {
    const pct = Math.min(100, Math.round((u.contextTokens / u.contextWindow) * 100));
    const track = element('div', 'telemetry-bar-track');
    track.setAttribute('role', 'meter');
    track.setAttribute('aria-label', 'Contexto usado');
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');
    track.setAttribute('aria-valuenow', String(pct));
    const fill = element('div', `telemetry-bar-fill${pct >= 85 ? ' is-high' : ''}`);
    fill.style.transform = `scaleX(${pct / 100})`;
    track.append(fill);
    box.append(track);
  }
  return box;
}

function drawNode(out, { selectedNode: node, snapshot, onFocusNode, onOpenFile }) {
  const current = snapshot.nodes.find((n) => n.id === node.id);
  out.append(element('small', 'muted', kindLabel(node.kind)));
  const action = nodeAction(current || node, nodeOps(snapshot.edges).get(node.id));
  const heading = element('h3', 'radar-detail-title radar-event-verb');
  heading.append(actionIcon(action.icon, `tone-${action.tone}`), node.kind === 'command' ? node.detail || 'Comando' : node.label);
  out.append(heading);
  if (node.kind === 'command') out.append(element('div', 'radar-mono radar-card', commandText(node)));
  else if (node.fullPath) {
    out.append(element('div', 'radar-mono', node.fullPath));
    if (node.kind === 'file' && onOpenFile) {
      const openBtn = element('button', 'radar-chip radar-open-code');
      openBtn.type = 'button';
      openBtn.dataset.key = `open-file:${node.fullPath}`;
      openBtn.append(actionIcon('file'), t('radar.openInCode', null, 'Abrir en Código'));
      openBtn.onclick = () => onOpenFile(node.fullPath);
      out.append(openBtn);
    }
  }
  if (!current) {
    out.append(element('p', 'muted', 'Ya terminó y salió de la vista en vivo. Sigue en el historial.'));
    return;
  }
  out.append(factList([
    ['Estado', current.running ? `En curso desde hace ${elapsed(Date.now() - current.lastActivityMs)}` : current.active ? 'Reciente' : 'Terminado'],
    ['Última actividad', relTime(current.lastActivityMs)],
    ['Veces', String(current.eventCount)],
  ]));
  if (current.collision) out.append(element('p', 'tone-del', 'Varios agentes están editando este archivo.'));

  const related = snapshot.edges.filter((e) => e.source === node.id || e.target === node.id);
  out.append(titled('layers', 'Relacionado'));
  for (const edge of related.slice(0, 30)) {
    const otherId = edge.source === node.id ? edge.target : edge.source;
    const other = snapshot.nodes.find((n) => n.id === otherId);
    if (other) out.append(kindButton(other, `${kindLabel(other.kind)} · ${edgeLabel(edge.kind)}${edge.weight > 1 ? ` ×${edge.weight}` : ''}`, snapshot, onFocusNode));
  }
}

/** List entry of a graph node, with the icon of what it is or what was done to it. */
function kindButton(node, note, snapshot, onFocusNode, selected = false) {
  if (node.kind === 'session' || node.kind === 'subagent') {
    const btn = listButton(node.id, node.label, note, onFocusNode, selected);
    const title = btn.querySelector('.radar-list-title');
    title.prepend(providerLogo(node.provider));
    title.append(modelChip(node.model));
    return btn;
  }
  const action = nodeAction(node, nodeOps(snapshot.edges).get(node.id));
  return listButton(node.id, nodeName(node), note, onFocusNode, selected, action.icon, action.tone);
}

const NODE_TYPES = [
  ['workspace', 'folder'],
  ['worktree', 'folder'],
  ['session', 'bot'],
  ['subagent', 'bot'],
  ['task_batch', 'layers'],
  ['mcp_server', 'layers'],
  ['context_rule', 'file'],
  ['browser', 'activity'],
  ['command', 'terminal'],
  ['file', 'file'],
];

function drawNodeList(out, { snapshot, selectedNode, onFocusNode, redraw }) {
  const nodes = snapshot.nodes || [];
  if (!nodes.length) {
    out.append(element('p', 'muted', 'No hay elementos en este periodo.'));
    return;
  }
  const button = (node) => {
    const note = [node.waitingHuman ? t('phase.waiting_human') : '', node.running && node.kind !== 'workspace' ? t('waterfall.activeNow') : '', node.collision ? t('graph.edge.collision') : '', node.subtitle].filter(Boolean).join(' · ');
    return kindButton(node, note, snapshot, onFocusNode, selectedNode?.id === node.id);
  };
  for (const [kind, iconName] of NODE_TYPES) {
    const items = nodes.filter((n) => n.kind === kind).map((n) => () => button(n));
    listSection(out, { iconName, title: kindLabel(kind), items, max: 12, redraw });
  }
}

function drawSources(out, { snapshot, onToggleProvider, onClearHistory }) {
  out.append(element('p', 'muted', 'El radar solo lee el historial local de cada proveedor. No lee credenciales ni la salida de los comandos.'));
  for (const src of snapshot.sources || []) {
    const card = element('div', 'radar-card');
    card.dataset.key = `src:${src.provider}`;
    const row = element('div', 'radar-card-row');
    row.append(providerTag(src.provider), element('small', 'muted', src.detected ? `${src.activeSessions} en vivo · ${src.totalSessions} en 24 h` : 'No instalado'));
    card.append(row);
    if (src.watchPaths?.length) {
      const paths = element('details', 'radar-paths');
      paths.append(element('summary', '', 'Carpetas'));
      for (const p of src.watchPaths) paths.append(element('div', 'radar-mono muted', p));
      card.append(paths);
    }
    const toggle = element('button', 'radar-chip', src.enabled ? 'Dejar de observar' : 'Observar');
    toggle.type = 'button';
    toggle.dataset.key = `toggle:${src.provider}`;
    toggle.setAttribute('aria-label', `${toggle.textContent} ${src.displayName}`);
    toggle.onclick = () => onToggleProvider(src.provider, !src.enabled);
    card.append(toggle);
    out.append(card);
  }

  const card = element('div', 'radar-card');
  card.append(
    element('strong', '', 'Historial del radar'),
    element('small', 'muted', 'Guarda 30 días de actividad. Los contadores de tokens no se borran.'),
  );
  const clear = element('button', 'radar-chip', 'Borrar historial');
  clear.type = 'button';
  clear.dataset.key = 'clear-history';
  clear.onclick = () => onClearHistory();
  card.append(clear);
  out.append(card);
}
