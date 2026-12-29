/**
 * Vista 5: Mission Floor / Ops Pods — Smooth Keyed Agent Workstations by Phase.
 * Uses keyed DOM updates (no full replaceChildren blink on every poll) and
 * displays each agent's live activity weight bar, current action, and touched files.
 */
import { modelChip } from '../format.js';
import { element } from '../dom.js';
import { agentMark } from './status/agent-mark.js';
import { originLabel, phaseLabel, providerMeta } from './radar-graph.js';
import { t, tPlural } from '../i18n.js';
import { actionIcon, actionTag, fileIcon, phaseIcon } from './radar-icons.js';
import { morph } from './radar-morph.js';
import { actionTarget, fileKey, fileNodeId, isRunning } from './radar-model.js';

/** `title` and `subtitle` are keys of the catalog: the board outlives a change of language. */
const STATIONS = [
  { id: 'thinking', title: 'phase.thinking', phases: ['thinking'] },
  { id: 'exploring', title: 'phase.exploring', subtitle: 'stations.exploringSub', phases: ['exploring'] },
  { id: 'planning', title: 'phase.planning', subtitle: 'stations.planningSub', phases: ['planning'] },
  { id: 'editing', title: 'phase.editing', phases: ['editing'] },
  { id: 'running', title: 'phase.running_command', subtitle: 'stations.runningSub', phases: ['running_command'] },
  { id: 'reviewing', title: 'stations.reviewing', subtitle: 'stations.reviewingSub', phases: ['reviewing', 'waiting_input', 'error'] },
];

/** A text that repaints itself when the language changes. */
function translated(tag, className, key) {
  const node = element(tag, className, key ? t(key) : '');
  if (key) node.dataset.i18n = key;
  return node;
}

function relTime(ms) {
  const diff = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diff < 5) return t('common.now');
  if (diff < 60) return `${diff}s`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
}

function baseName(p) {
  const s = String(p || '');
  const parts = s.split(/[\\/]/);
  return parts[parts.length - 1] || s;
}

function ensureGridShell(container) {
  if (container._opsShell) return container._opsShell;
  container.replaceChildren();
  const grid = element('div', 'opsfloor-grid');
  const bays = new Map();

  for (const st of STATIONS) {
    const bay = element('section', `opsfloor-bay opsfloor-bay-${st.id}`);
    const head = element('header', 'opsfloor-bay-head');
    const titleWrap = element('div', 'opsfloor-bay-title');
    titleWrap.append(
      actionIcon(phaseIcon(st.phases[0]), `opsfloor-bay-icon opsfloor-icon-${st.id}`),
      translated('strong', '', st.title),
      translated('small', 'muted', st.subtitle),
    );
    const countEl = element('span', 'opsfloor-bay-count', '0');
    countEl.dataset.flash = '';
    head.append(titleWrap, countEl);
    const podsHost = element('div', 'opsfloor-pods');
    bay.append(head, podsHost);
    grid.append(bay);
    bays.set(st.id, { bay, countEl, podsHost, spec: st });
  }

  const dock = element('section', 'opsfloor-dock hidden');
  const dockHead = element('header', 'opsfloor-bay-head');
  const dockTitle = element('strong');
  dockHead.append(dockTitle, translated('small', 'muted', 'stations.noActivityNow'));
  const dockPods = element('div', 'opsfloor-dock-grid');
  dock.append(dockHead, dockPods);

  container.append(grid, dock);
  container._opsShell = { bays, dock, dockTitle, dockPods };
  return container._opsShell;
}

export function renderOpsFloor(container, snapshot, { selectedId, onSelectNode }) {
  if (!snapshot) return;
  const shell = ensureGridShell(container);

  const sessions = [...(snapshot.sessions || [])].sort((a, b) =>
    (b.active ? 1 : 0) - (a.active ? 1 : 0) || a.sessionId.localeCompare(b.sessionId)
  );
  const events = snapshot.recentEvents || [];
  const collisions = new Set((snapshot.collisions || []).map((c) => c.filePath)); // keys, see fileKey;
  const maxEvents = Math.max(1, ...sessions.map((s) => s.eventCount || 1));

  const latestBySession = new Map();
  const filesBySession = new Map();
  for (const ev of events) {
    if (ev.kind === 'phase_changed') continue;
    const latest = latestBySession.get(ev.sessionId);
    if (!latest || (isRunning(ev) && !isRunning(latest))) latestBySession.set(ev.sessionId, ev);
    if (ev.targetPath) {
      if (!filesBySession.has(ev.sessionId)) filesBySession.set(ev.sessionId, []);
      const arr = filesBySession.get(ev.sessionId);
      if (arr.length < 4 && !arr.some((f) => f.path === ev.targetPath)) {
        arr.push({ path: ev.targetPath, action: ev.fileAction || 'read' });
      }
    }
  }

  const assignedIds = new Set();

  for (const { bay, countEl, podsHost, spec } of shell.bays.values()) {
    const stationSessions = sessions.filter((s) => spec.phases.includes(s.phase));
    for (const s of stationSessions) assignedIds.add(s.sessionId);
    bay.classList.toggle('has-agents', stationSessions.length > 0);
    morph(countEl, [document.createTextNode(String(stationSessions.length))]);
    reconcilePods(podsHost, stationSessions, latestBySession, filesBySession, collisions, maxEvents, selectedId, onSelectNode, snapshot, t('stations.noAgent'));
  }

  const idleSessions = sessions.filter((s) => !assignedIds.has(s.sessionId)).slice(0, 24);
  shell.dock.classList.toggle('hidden', idleSessions.length === 0);
  if (idleSessions.length > 0) {
    shell.dockTitle.textContent = t('stations.paused', { count: idleSessions.length });
    reconcilePods(shell.dockPods, idleSessions, latestBySession, filesBySession, collisions, maxEvents, selectedId, onSelectNode, snapshot, '');
  }
}

function reconcilePods(host, list, latestBySession, filesBySession, collisions, maxEvents, selectedId, onSelectNode, snapshot, emptyText) {
  if (!list.length) {
    morph(host, emptyText ? [element('div', 'opsfloor-empty-slot', emptyText)] : []);
    return;
  }
  morph(host, list.map((sess) => buildPodCard(
    sess,
    latestBySession.get(sess.sessionId),
    filesBySession.get(sess.sessionId) || [],
    collisions,
    maxEvents,
    selectedId,
    onSelectNode,
    snapshot,
  )));
}

function buildPodCard(sess, latestEv, recentFiles, collisions, maxEvents, selectedId, onSelectNode, snapshot) {
  const meta = providerMeta(sess.provider);
  const nodeId = `sess:${sess.sessionId}`;
  const hasCollision = recentFiles.some((f) => collisions.has(fileKey(f.path)));

  const card = element(
    'article',
    `ops-pod${sess.active ? ' is-live' : ''}${selectedId === nodeId ? ' is-selected' : ''}${hasCollision ? ' is-collision' : ''}`,
  );
  card.dataset.key = nodeId;
  card.tabIndex = 0;
  card.setAttribute('role', 'button');
  card.setAttribute('aria-label', `${meta.label} ${sess.title || sess.sessionId}: ${phaseLabel(sess.phase)}`);

  const selectSession = () => {
    const node = (snapshot.nodes || []).find((n) => n.id === nodeId) || {
      id: nodeId,
      kind: 'session',
      label: sess.title || meta.label,
      provider: sess.provider,
      phase: sess.phase,
      workspacePath: sess.workspacePath,
      eventCount: sess.eventCount,
      lastActivityMs: sess.lastSeenMs,
      active: sess.active,
    };
    onSelectNode?.(node);
  };

  card.onclick = selectSession;
  card.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      selectSession();
    }
  };

  const top = element('div', 'ops-pod-head');
  const avatar = element('div', `ops-pod-avatar${sess.active ? ' pulse' : ''}`);
  avatar.title = meta.label;
  avatar.append(agentMark(sess.sessionId, sess.provider, { live: true }));

  const info = element('div', 'ops-pod-info');
  const where = element('div', 'ops-pod-meta');
  where.append(
    actionIcon('folder'),
    element('span', 'radar-clip', [baseName(sess.workspacePath), originLabel(sess.origin), relTime(sess.lastSeenMs)].filter(Boolean).join(' · ')),
  );
  const title = element('strong', 'ops-pod-title', sess.title || `${meta.label} · ${sess.sessionId.slice(0, 8)}`);
  title.title = title.textContent;
  const who = element('div', 'ops-pod-provider');
  who.append(modelChip(sess.model), [meta.label, tPlural('graph.eventsCount', sess.eventCount || 0)].join(' · '));
  info.append(title, who, where);

  const badge = element('span', `ops-pod-status${sess.active ? ' live' : ''}`, sess.active ? t('stations.live') : t('phase.idle'));
  top.append(avatar, info, badge);
  card.append(top);

  // Activity weight bar
  const weightPct = Math.max(6, Math.round(((sess.eventCount || 1) / maxEvents) * 100));
  const meter = element('div', 'ops-pod-meter');
  const fill = element('div', 'ops-pod-meter-fill');
  fill.style.transform = `scaleX(${weightPct / 100})`;
  fill.style.background = meta.color;
  meter.append(fill);
  card.append(meter);

  // Live action speech bubble
  const bubble = element('div', 'ops-pod-bubble');
  bubble.dataset.flash = '';
  if (latestEv) {
    const text = latestEv.targetPath ? baseName(latestEv.targetPath) : actionTarget(latestEv);
    bubble.append(actionTag(latestEv), element('span', 'radar-mono radar-clip-2', text));
    bubble.title = actionTarget(latestEv);
  } else {
    bubble.append(actionIcon(phaseIcon(sess.phase)), element('span', 'muted', phaseLabel(sess.phase)));
  }
  card.append(bubble);

  if (recentFiles.length) {
    const chips = element('div', 'ops-pod-files');
    for (const f of recentFiles) {
      const isCol = collisions.has(fileKey(f.path));
      const chip = element('span', `ops-file-chip${isCol ? ' collision' : ''}`);
      chip.dataset.key = f.path;
      chip.title = f.path;
      const chipIcon = isCol ? 'alert' : ['edit', 'write'].includes(f.action) ? 'pencil' : f.action === 'delete' ? 'trash' : fileIcon(f.path);
      chip.append(actionIcon(chipIcon, `tone-${isCol || f.action === 'delete' ? 'del' : ['edit', 'write'].includes(f.action) ? 'write' : 'read'}`), baseName(f.path));
      chip.onclick = (e) => {
        e.stopPropagation();
        const fileNode = (snapshot.nodes || []).find((n) => n.id === fileNodeId(f.path));
        if (fileNode) onSelectNode?.(fileNode);
      };
      chips.append(chip);
    }
    card.append(chips);
  }

  return card;
}
