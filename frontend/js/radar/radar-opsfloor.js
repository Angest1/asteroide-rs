/**
 * Vista 3: Mission Floor / Ops Pods — Animated Agent Workstations by Phase.
 * Displays live agents as cyber pods docked in their current cognitive/execution station
 * (THINKING, EXPLORING, PLANNING, EDITING, RUNNING, REVIEWING) with live action bubbles
 * and clickable touched-file chips. Zero innerHTML; strict CSP safe.
 */
import { element } from '../dom.js';
import { phaseLabel, providerMeta } from './radar-graph.js';

const STATIONS = [
  { id: 'thinking', title: 'THINKING', subtitle: 'Razonamiento y contexto', phases: ['thinking'] },
  { id: 'exploring', title: 'EXPLORING', subtitle: 'Lectura y búsqueda', phases: ['exploring'] },
  { id: 'planning', title: 'PLANNING', subtitle: 'Arquitectura y plan', phases: ['planning'] },
  { id: 'editing', title: 'EDITING', subtitle: 'Modificación de código', phases: ['editing'] },
  { id: 'running', title: 'TERMINAL', subtitle: 'Comandos y tests', phases: ['running_command'] },
  { id: 'reviewing', title: 'REVIEW / WAIT', subtitle: 'Revisión y espera', phases: ['reviewing', 'waiting_input', 'error'] },
];

function relTime(ms) {
  const diff = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diff < 5) return 'ahora';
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

export function renderOpsFloor(container, snapshot, { selectedId, onSelectNode }) {
  container.replaceChildren();
  if (!snapshot) return;

  const sessions = snapshot.sessions || [];
  const events = snapshot.recentEvents || [];
  const collisions = new Set((snapshot.collisions || []).map((c) => c.filePath));

  // Map latest event & recent files per session
  const latestBySession = new Map();
  const filesBySession = new Map();
  for (const ev of events) {
    if (!latestBySession.has(ev.sessionId)) latestBySession.set(ev.sessionId, ev);
    if (ev.targetPath) {
      if (!filesBySession.has(ev.sessionId)) filesBySession.set(ev.sessionId, []);
      const arr = filesBySession.get(ev.sessionId);
      if (arr.length < 4 && !arr.some((f) => f.path === ev.targetPath)) {
        arr.push({ path: ev.targetPath, action: ev.fileAction || 'read' });
      }
    }
  }

  const grid = element('div', 'opsfloor-grid');
  const assignedIds = new Set();

  for (const st of STATIONS) {
    const stationSessions = sessions.filter((s) => st.phases.includes(s.phase));
    for (const s of stationSessions) assignedIds.add(s.sessionId);

    const bay = element('section', `opsfloor-bay opsfloor-bay-${st.id}${stationSessions.length ? ' has-agents' : ''}`);
    const head = element('header', 'opsfloor-bay-head');
    const titleWrap = element('div', 'opsfloor-bay-title');
    titleWrap.append(
      element('span', `opsfloor-bay-dot opsfloor-dot-${st.id}`),
      element('strong', '', st.title),
      element('small', 'muted', st.subtitle),
    );
    head.append(titleWrap, element('span', 'opsfloor-bay-count', String(stationSessions.length)));
    bay.append(head);

    const podsHost = element('div', 'opsfloor-pods');
    if (!stationSessions.length) {
      podsHost.append(element('div', 'opsfloor-empty-slot', 'Estación libre'));
    } else {
      for (const sess of stationSessions) {
        podsHost.append(
          buildPodCard(sess, latestBySession.get(sess.sessionId), filesBySession.get(sess.sessionId) || [], collisions, selectedId, onSelectNode, snapshot),
        );
      }
    }
    bay.append(podsHost);
    grid.append(bay);
  }

  container.append(grid);

  // Idle / Standby dock (shown if any sessions are idle, e.g. in historical windows)
  const idleSessions = sessions.filter((s) => !assignedIds.has(s.sessionId));
  if (idleSessions.length) {
    const dock = element('section', 'opsfloor-dock');
    const dockHead = element('header', 'opsfloor-bay-head');
    dockHead.append(
      element('strong', '', `STANDBY / IDLE (${idleSessions.length})`),
      element('small', 'muted', 'Sesiones en reposo dentro de la ventana seleccionada'),
    );
    dock.append(dockHead);

    const dockPods = element('div', 'opsfloor-dock-grid');
    for (const sess of idleSessions.slice(0, 24)) {
      dockPods.append(
        buildPodCard(sess, latestBySession.get(sess.sessionId), filesBySession.get(sess.sessionId) || [], collisions, selectedId, onSelectNode, snapshot),
      );
    }
    dock.append(dockPods);
    container.append(dock);
  }
}

function buildPodCard(sess, latestEv, recentFiles, collisions, selectedId, onSelectNode, snapshot) {
  const meta = providerMeta(sess.provider);
  const nodeId = `sess:${sess.sessionId}`;
  const hasCollision = recentFiles.some((f) => collisions.has(f.path));

  const card = element(
    'article',
    `ops-pod${sess.active ? ' is-live' : ''}${selectedId === nodeId ? ' is-selected' : ''}${hasCollision ? ' is-collision' : ''}`,
  );
  card.tabIndex = 0;
  card.setAttribute('role', 'button');
  card.setAttribute('aria-label', `${meta.label} ${sess.title || sess.sessionId} en ${phaseLabel(sess.phase)}`);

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

  card.addEventListener('click', selectSession);
  card.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      selectSession();
    }
  });

  // Header: Provider avatar + title + live timer
  const top = element('div', 'ops-pod-head');
  const avatar = element('div', `ops-pod-avatar${sess.active ? ' pulse' : ''}`, meta.emblem);
  avatar.style.borderColor = meta.color;
  avatar.style.color = meta.color;

  const info = element('div', 'ops-pod-info');
  info.append(
    element('strong', 'ops-pod-title', sess.title || `${meta.label} · ${sess.sessionId.slice(0, 8)}`),
    element('div', 'ops-pod-meta', `${meta.label} · ${baseName(sess.workspacePath)} · ${relTime(sess.lastSeenMs)}`),
  );

  const badge = element('span', `ops-pod-status${sess.active ? ' live' : ''}`, sess.active ? '● LIVE' : '○ IDLE');
  top.append(avatar, info, badge);
  card.append(top);

  // Live action speech bubble
  const bubble = element('div', 'ops-pod-bubble');
  if (latestEv?.targetPath) {
    bubble.append(
      element('span', `ops-action-tag ops-act-${latestEv.fileAction || 'read'}`, (latestEv.fileAction || 'FILE').toUpperCase()),
      element('span', 'radar-mono', baseName(latestEv.targetPath)),
    );
  } else if (latestEv?.commandSummary) {
    bubble.append(
      element('span', 'ops-action-tag ops-act-exec', 'CMD'),
      element('span', 'radar-mono', latestEv.commandSummary),
    );
  } else if (latestEv?.toolName) {
    bubble.append(
      element('span', 'ops-action-tag ops-act-tool', 'TOOL'),
      element('span', 'radar-mono', latestEv.toolName),
    );
  } else {
    bubble.append(element('span', 'muted', `${phaseLabel(sess.phase)} · ${sess.eventCount} eventos`));
  }
  card.append(bubble);

  // Recent file chips
  if (recentFiles.length) {
    const chips = element('div', 'ops-pod-files');
    for (const f of recentFiles) {
      const isCol = collisions.has(f.path);
      const chip = element('button', `ops-file-chip${isCol ? ' collision' : ''}`);
      chip.type = 'button';
      chip.title = f.path;
      chip.textContent = `${isCol ? '⚠ ' : ''}${baseName(f.path)}`;
      chip.addEventListener('click', (e) => {
        e.stopPropagation();
        const fileNode = (snapshot.nodes || []).find((n) => n.id === `file:${f.path}`);
        if (fileNode) onSelectNode?.(fileNode);
      });
      chips.append(chip);
    }
    card.append(chips);
  }

  return card;
}
