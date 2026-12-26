/**
 * Consolidated Right Drawer Observability views (`D-045`, `D-048`):
 * - Detected Agents (passive CLIs & Radar sources, zero execution/auto-approve switches)
 * - Activity & Events (selected Graph node detail + waiting-human + collisions + event timeline)
 * - Live Logs (`GET /api/logs` + clear)
 * - Combined Changes & Terminals chronological timeline
 */
import { S } from './state.js';
import { api, post } from './api.js';
import { createFileAccordion } from './changes-view.js';
import { createTerminalItem } from './terminals-view.js';
import { renderInspectorContent } from './radar/radar-inspector.js';
import { clearRadarSelection, focusRadarNodeById, refreshRadarNow } from './radar/radar-view.js';
import { setCenterView } from './shell.js';
import { providerLogo } from './brand-logos.js';
import { confirmDialog } from './confirm.js';
import { $, element } from './dom.js';
import { stamp } from './format.js';
import { t } from './i18n.js';
import { showNotice } from './ui.js';

export function renderDetectedAgents() {
  const host = $('#agents');
  const countEl = $('#agent-count');
  if (!host) return;
  const sources = S.radarSources || S.radarSnapshot?.sources || [];
  const detected = sources.filter((s) => s.detected);
  if (countEl) countEl.textContent = `${detected.length}/${sources.length}`;

  if (!sources.length) {
    host.replaceChildren(element('p', 'empty-copy', t('drawer.noSources', null, 'Consultando fuentes locales de telemetría…')));
    return;
  }

  host.replaceChildren(...sources.map((src) => {
    const card = element('div', `agent-card passive-agent-card${src.detected ? ' is-detected' : ''}`);
    const head = element('div', 'agent-card-head');
    const title = element('div', 'agent-card-title');
    title.append(providerLogo(src.provider), element('strong', '', src.displayName));
    const pill = element(
      'span',
      `state-pill ${src.detected ? (src.activeSessions > 0 ? 'running' : 'safe') : 'bypassed'}`,
      src.detected
        ? (src.activeSessions > 0 ? `${src.activeSessions} live` : t('drawer.detected', null, 'Detectado'))
        : t('drawer.notDetected', null, 'No detectado'),
    );
    head.append(title, pill);
    card.append(head);

    const meta = element('p', 'muted agent-card-meta');
    meta.textContent = src.detected
      ? `${src.activeSessions || 0} live · ${src.totalSessions || 0} (24h)`
      : t('drawer.noLocalTraces', null, 'Sin trazas locales detectadas');
    card.append(meta);

    if (src.watchPaths?.length) {
      const details = element('details', 'radar-paths');
      details.append(element('summary', '', t('drawer.observedPaths', null, 'Rutas observadas (solo lectura)')));
      for (const p of src.watchPaths) details.append(element('div', 'radar-mono muted', p));
      card.append(details);
    }
    return card;
  }));
}

export function renderActivityTab() {
  const host = $('#events');
  const backBtn = $('#activity-clear-node');
  const titleEl = $('#activity-heading');
  if (!host) return;
  const hasNode = Boolean(S.selectedNode);
  backBtn?.classList.toggle('hidden', !hasNode);
  if (titleEl) {
    titleEl.textContent = hasNode
      ? t('drawer.nodeDetail', null, 'Detalle del nodo')
      : t('drawer.activityTitle', null, 'Actividad y eventos');
  }

  renderInspectorContent(host, {
    tab: 'detail',
    snapshot: S.radarSnapshot,
    selectedNode: S.selectedNode,
    sessionDetail: S.selectedSessionDetail,
    sessionError: S.selectedSessionError,
    onFocusNode: (nodeId) => {
      setCenterView('graph');
      focusRadarNodeById(nodeId);
    },
    onOpenChat: (sessionId) => {
      if (sessionId) S.selectedSessionId = sessionId;
      setCenterView('chat');
    },
    onToggleProvider: async () => {},
    onClearHistory: async () => {
      const ok = await confirmDialog({
        title: t('settings.clearRadarHistory', null, 'Borrar el historial del radar'),
        message: t('settings.clearRadarHistoryMsg', null, 'Se borran las sesiones y la actividad guardadas en radar.db. No se tocan archivos de proyectos ni contadores de tokens.'),
        confirmText: t('common.confirm'),
        cancelText: t('common.cancel'),
        variant: 'danger',
      });
      if (!ok) return;
      try {
        await post('/api/radar/clear', { confirm: true });
        clearRadarSelection();
        await refreshRadarNow(true);
        showNotice(t('settings.radarHistoryCleared', null, 'Historial del radar borrado.'));
      } catch (err) {
        showNotice(err.message, true);
      }
    },
  });
}

export async function showLogs() {
  const host = $('#log-view');
  if (!host) return;
  try {
    const res = await api('/api/logs');
    S.logBuffer = res?.logs || [];
  } catch (err) {
    host.replaceChildren(element('p', 'empty-copy', err.message));
    return;
  }
  if (!S.logBuffer.length) {
    host.replaceChildren(element('p', 'empty-copy', t('drawer.logsEmpty', null, 'Sin logs internos registrados aún.')));
    return;
  }
  host.replaceChildren(...[...S.logBuffer].reverse().map((entry) => {
    const row = element('div', `log-line log-${entry.level || 'info'}`);
    row.append(
      element('span', 'log-time', stamp(entry.timestamp)),
      element('span', 'log-source', `[${entry.source || 'app'}]`),
      element('span', 'log-msg', entry.message || ''),
    );
    return row;
  }));
}

export async function clearLogs() {
  try {
    await post('/api/logs/clear', {});
    S.logBuffer = [];
    await showLogs();
  } catch (err) {
    showNotice(err.message, true);
  }
}

export function renderCombinedObservability() {
  const timeline = $('#obs-timeline');
  const empty = $('#obs-timeline-empty');
  const pill = $('#obs-summary-pill');
  const badge = $('#observability-tab-count');
  if (!timeline) return;

  const items = [];
  for (const f of S.workspaceChanges?.files || []) {
    items.push({ kind: 'file', ts: Date.parse(f.lastUpdated || '') || 0, data: f });
  }
  for (const p of S.workspaceTerminals || []) {
    items.push({ kind: 'terminal', ts: p.timestampMs || Date.parse(p.startedAt || '') || 0, data: p });
  }
  items.sort((a, b) => b.ts - a.ts);

  if (badge) {
    badge.textContent = items.length > 99 ? '99+' : String(items.length);
    badge.classList.toggle('hidden', items.length <= 0);
  }
  if (!items.length) {
    timeline.replaceChildren();
    empty?.classList.remove('hidden');
    pill?.classList.add('hidden');
    return;
  }
  empty?.classList.add('hidden');
  if (pill) {
    pill.textContent = `${(S.workspaceChanges?.files || []).length} files · ${(S.workspaceTerminals || []).length} cmds`;
    pill.classList.remove('hidden');
  }
  timeline.replaceChildren(...items.map((it) => (
    it.kind === 'file'
      ? createFileAccordion(it.data, S.userExpandedFilePaths.has(it.data.path))
      : createTerminalItem(it.data)
  )));
}
