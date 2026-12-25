/**
 * Radar Inspector Drawer (SRP: renders selected node detail, live event feed,
 * accessible node index, and provider sources panel).
 */
import { element } from '../dom.js';
import { phaseLabel, providerMeta } from './radar-graph.js';

function relTime(ms) {
  const diff = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diff < 5) return 'ahora';
  if (diff < 60) return `hace ${diff}s`;
  if (diff < 3600) return `hace ${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `hace ${Math.floor(diff / 3600)}h`;
  return `hace ${Math.floor(diff / 86400)}d`;
}

export function renderInspectorContent(container, { tab, snapshot, selectedNode, sessionDetail, onFocusNode, onToggleProvider, onClearHistory }) {
  container.replaceChildren();
  if (!snapshot) {
    container.append(element('p', 'muted', 'Cargando telemetría…'));
    return;
  }

  if (tab === 'sources') {
    renderSourcesTab(container, snapshot, onToggleProvider, onClearHistory);
    return;
  }

  if (tab === 'nodes') {
    renderAccessibleNodesTab(container, snapshot, selectedNode, onFocusNode);
    return;
  }

  if (selectedNode) {
    renderSelectedNode(container, selectedNode, snapshot, sessionDetail, onFocusNode);
    return;
  }

  // Default overview: collisions + live feed
  if (snapshot.collisions?.length) {
    const colCard = element('div', 'radar-card');
    colCard.append(element('strong', '', `Colisiones activas (${snapshot.collisions.length})`));
    for (const c of snapshot.collisions) {
      const btn = element('button', 'radar-node-list-btn');
      btn.type = 'button';
      btn.append(
        element('span', 'radar-mono', c.filePath),
        element('small', 'muted', `${c.providers.join(' + ')} · ${relTime(c.lastTouchMs)}`),
      );
      btn.addEventListener('click', () => onFocusNode(`file:${c.filePath}`));
      colCard.append(btn);
    }
    container.append(colCard);
  }

  const feedHead = element('div', 'radar-card-row');
  feedHead.append(
    element('strong', '', `Actividad reciente (${snapshot.recentEvents?.length || 0})`),
    element('span', 'muted', `Total: ${snapshot.totalEventsInWindow || 0}`),
  );
  container.append(feedHead);

  if (!snapshot.recentEvents?.length) {
    container.append(element('p', 'muted', 'Sin eventos en esta ventana. Cambia la ventana temporal (24h / 7d) o inicia una sesión en cualquiera de tus agentes.'));
    return;
  }

  for (const ev of snapshot.recentEvents.slice(0, 60)) {
    const meta = providerMeta(ev.provider);
    const row = element('div', 'radar-event-row');
    const top = element('div', 'radar-card-row');
    const prov = element('strong', '', `${meta.emblem} · ${meta.label}`);
    prov.style.color = meta.color;
    top.append(prov, element('span', 'radar-phase-badge', phaseLabel(ev.phase)));
    row.append(top);
    if (ev.targetPath) row.append(element('div', 'radar-mono', `${ev.fileAction || 'touch'}: ${ev.targetPath}`));
    else if (ev.commandSummary) row.append(element('div', 'radar-mono', `$ ${ev.commandSummary}`));
    else if (ev.toolName) row.append(element('div', 'radar-mono', `tool: ${ev.toolName}`));
    else if (ev.title) row.append(element('div', '', ev.title));
    row.append(element('small', 'muted', `${ev.workspacePath} · ${relTime(ev.timestampMs)}`));
    container.append(row);
  }
}

function renderSelectedNode(container, node, snapshot, sessionDetail, onFocusNode) {
  const header = element('div', 'radar-card');
  const top = element('div', 'radar-card-row');
  top.append(element('strong', '', node.label), element('span', 'radar-phase-badge', node.kind.toUpperCase()));
  header.append(top);
  if (node.provider) {
    const meta = providerMeta(node.provider);
    const prov = element('div', '', `${meta.label}${node.phase ? ` · ${phaseLabel(node.phase)}` : ''}`);
    prov.style.color = meta.color;
    header.append(prov);
  }
  if (node.fullPath) header.append(element('div', 'radar-mono', node.fullPath));
  else if (node.workspacePath) header.append(element('div', 'radar-mono', node.workspacePath));
  header.append(element('small', 'muted', `Eventos: ${node.eventCount} · Última actividad: ${relTime(node.lastActivityMs)}`));
  if (node.collision) {
    header.append(element('div', 'radar-phase-badge', '⚠ COLISIÓN MULTI-AGENTE DETECTADA'));
  }
  container.append(header);

  if (node.kind === 'session' && sessionDetail) {
    if (sessionDetail.fileTouches?.length) {
      const filesCard = element('div', 'radar-card');
      filesCard.append(element('strong', '', `Archivos tocados (${sessionDetail.fileTouches.length})`));
      for (const ft of sessionDetail.fileTouches.slice(0, 40)) {
        const row = element('div', 'radar-event-row');
        row.append(
          element('div', 'radar-mono', ft.filePath),
          element('small', 'muted', `${ft.action.toUpperCase()} ×${ft.touchCount} · ${relTime(ft.lastSeenMs)}`),
        );
        filesCard.append(row);
      }
      container.append(filesCard);
    }

    const evCard = element('div', 'radar-card');
    evCard.append(element('strong', '', `Timeline (${sessionDetail.events?.length || 0})`));
    for (const ev of (sessionDetail.events || []).slice(0, 40)) {
      const row = element('div', 'radar-event-row');
      row.append(
        element('div', 'radar-card-row', ''),
      );
      const rTop = row.firstChild;
      rTop.append(element('span', 'radar-phase-badge', phaseLabel(ev.phase)), element('small', 'muted', relTime(ev.timestampMs)));
      if (ev.targetPath) row.append(element('div', 'radar-mono', `${ev.fileAction || 'file'}: ${ev.targetPath}`));
      else if (ev.commandSummary) row.append(element('div', 'radar-mono', `$ ${ev.commandSummary}`));
      else if (ev.toolName) row.append(element('div', 'radar-mono', ev.toolName));
      evCard.append(row);
    }
    container.append(evCard);
  } else {
    // Show connected edges / sessions for file, command, or workspace nodes
    const related = (snapshot.edges || []).filter((e) => e.source === node.id || e.target === node.id);
    const relCard = element('div', 'radar-card');
    relCard.append(element('strong', '', `Conexiones (${related.length})`));
    for (const edge of related.slice(0, 30)) {
      const otherId = edge.source === node.id ? edge.target : edge.source;
      const other = (snapshot.nodes || []).find((n) => n.id === otherId);
      if (!other) continue;
      const btn = element('button', 'radar-node-list-btn');
      btn.type = 'button';
      btn.append(
        element('strong', '', other.label),
        element('small', 'muted', `${edge.kind.toUpperCase()} ×${edge.weight} · ${other.kind}`),
      );
      btn.addEventListener('click', () => onFocusNode(other.id));
      relCard.append(btn);
    }
    container.append(relCard);
  }
}

function renderAccessibleNodesTab(container, snapshot, selectedNode, onFocusNode) {
  container.append(element('small', 'muted', 'Lista accesible por teclado (WCAG 2.2 AA). Selecciona un nodo para enfocarlo en el grafo.'));
  for (const node of (snapshot.nodes || []).slice(0, 120)) {
    const btn = element('button', `radar-node-list-btn${selectedNode?.id === node.id ? ' selected' : ''}`);
    btn.type = 'button';
    const top = element('div', 'radar-card-row');
    top.append(element('strong', '', node.label), element('span', 'radar-phase-badge', node.collision ? '⚠ COLISIÓN' : node.kind.toUpperCase()));
    btn.append(top);
    if (node.subtitle) btn.append(element('small', 'muted', node.subtitle));
    btn.addEventListener('click', () => onFocusNode(node.id));
    container.append(btn);
  }
}

function renderSourcesTab(container, snapshot, onToggleProvider, onClearHistory) {
  container.append(element('strong', '', 'Proveedores observados (solo lectura, sin credenciales)'));
  for (const src of snapshot.sources || []) {
    const card = element('div', 'radar-card');
    const row = element('div', 'radar-card-row');
    const meta = providerMeta(src.provider);
    const title = element('strong', '', `${meta.emblem} · ${src.displayName}`);
    title.style.color = meta.color;
    const status = element('span', 'radar-phase-badge', src.detected ? `${src.activeSessions} activos / ${src.totalSessions}` : 'NO DETECTADO');
    row.append(title, status);
    card.append(row);
    if (src.watchPaths?.length) {
      card.append(element('div', 'radar-mono muted', src.watchPaths.join(', ')));
    }
    const toggleBtn = element('button', 'radar-chip');
    toggleBtn.type = 'button';
    toggleBtn.textContent = src.enabled ? 'Activo (clic para silenciar)' : 'Silenciado (clic para activar)';
    toggleBtn.addEventListener('click', () => onToggleProvider(src.provider, !src.enabled));
    card.append(toggleBtn);
    container.append(card);
  }

  const dangerCard = element('div', 'radar-card');
  dangerCard.append(
    element('strong', '', 'Historial SQLite (retención 30 días)'),
    element('small', 'muted', 'Almacena metadatos redactados en %LOCALAPPDATA%\\AsteroIDE\\radar.db.'),
  );
  const clearBtn = element('button', 'radar-chip');
  clearBtn.type = 'button';
  clearBtn.textContent = 'Limpiar historial del Radar';
  clearBtn.addEventListener('click', () => onClearHistory());
  dangerCard.append(clearBtn);
  container.append(dangerCard);
}
