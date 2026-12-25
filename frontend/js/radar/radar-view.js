/**
 * Live Multi-Provider Agent Radar Mode Controller.
 * Operates completely independently of the Orchestrator (`D-005`..`D-009`).
 */
import { api, post } from '../api.js';
import { confirmDialog } from '../confirm.js';
import { $, element } from '../dom.js';
import { initRuntime, openAuthenticatedSse, persistLastMode } from '../runtime-bridge.js';
import { showNotice } from '../ui.js';
import { phaseLabel, providerMeta, RadarGraphCanvas } from './radar-graph.js';
import { renderInspectorContent } from './radar-inspector.js';

const R = {
  open: false,
  window: '24h',
  provider: '',
  workspace: '',
  inspectorTab: 'detail',
  snapshot: null,
  selectedNode: null,
  sessionDetail: null,
  graph: null,
  closeSse: null,
  pollTimer: null,
  initialized: false,
};

export function initRadarMode() {
  if (R.initialized) return;
  R.initialized = true;

  const canvas = $('#radar-canvas');
  if (!canvas) return;

  R.graph = new RadarGraphCanvas(canvas, {
    onSelectNode: (node) => {
      R.selectedNode = node;
      R.sessionDetail = null;
      if (node) R.inspectorTab = 'detail';
      renderInspector();
      if (node && node.kind === 'session') {
        const rawId = node.id.replace(/^sess:/, '');
        void loadSessionDetail(rawId);
      }
    },
    onHoverNode: (node, sx, sy) => {
      const tip = $('#radar-tooltip');
      if (!tip) return;
      if (!node) {
        tip.classList.add('hidden');
        return;
      }
      tip.classList.remove('hidden');
      tip.style.left = `${Math.round(sx)}px`;
      tip.style.top = `${Math.round(sy)}px`;
      tip.replaceChildren(
        element('strong', '', node.label),
        element('div', 'muted', `${node.kind.toUpperCase()}${node.phase ? ` · ${phaseLabel(node.phase)}` : ''} · ${node.eventCount} eventos`),
        node.subtitle ? element('div', 'radar-mono', node.subtitle) : element('span', '', ''),
      );
    },
  });

  // Top-bar mode toggles
  $('#mode-toggle-radar')?.addEventListener('click', () => void setAppMode('radar'));
  $('#radar-back-orchestrator')?.addEventListener('click', () => void setAppMode('orchestrator'));

  // Keyboard shortcut: Ctrl+Shift+R toggles Orchestrator <-> Live Radar
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'g') {
      e.preventDefault();
      void setAppMode(R.open ? 'orchestrator' : 'radar');
    }
  });

  // Window buttons
  for (const btn of document.querySelectorAll('.radar-window-btn')) {
    btn.addEventListener('click', () => {
      R.window = btn.dataset.window || '24h';
      for (const b of document.querySelectorAll('.radar-window-btn')) {
        b.classList.toggle('active', b === btn);
      }
      void refreshSnapshot(true);
    });
  }

  // Workspace search filter
  $('#radar-workspace-filter')?.addEventListener('input', (e) => {
    R.workspace = e.target.value || '';
    void refreshSnapshot(false);
  });

  // Zoom / Fit / Refresh / Theme
  $('#radar-zoom-in')?.addEventListener('click', () => R.graph?.zoomBy(1.2));
  $('#radar-zoom-out')?.addEventListener('click', () => R.graph?.zoomBy(0.83));
  $('#radar-zoom-fit')?.addEventListener('click', () => R.graph?.fitToView());
  $('#radar-refresh-btn')?.addEventListener('click', () => void refreshSnapshot(false));
  $('#radar-theme-btn')?.addEventListener('click', () => {
    if (window.SWETheme) window.SWETheme.toggle();
    R.graph?.draw(performance.now());
  });

  // Inspector tabs
  for (const tabBtn of document.querySelectorAll('.radar-ins-tab')) {
    tabBtn.addEventListener('click', () => {
      R.inspectorTab = tabBtn.dataset.insTab || 'detail';
      for (const t of document.querySelectorAll('.radar-ins-tab')) {
        t.classList.toggle('active', t === tabBtn);
      }
      renderInspector();
    });
  }

  // Initial runtime check: honor launchMode (`radar` from CLI / last mode preference `D-009`)
  void initRuntime().then(async (rt) => {
    const startRadar = rt.launchMode === 'radar' || /^\/(radar|observer)\b/i.test(window.location.pathname);
    if (startRadar) {
      await setAppMode('radar', false);
    } else {
      // Background lightweight poll to keep active-agent badge updated on the Orchestrator header pill
      void refreshBadgeOnly();
      setInterval(() => {
        if (!R.open) void refreshBadgeOnly();
      }, 6000);
    }
  });
}

export async function setAppMode(mode, persist = true) {
  const toRadar = mode === 'radar';
  R.open = toRadar;
  $('#radar-workspace')?.classList.toggle('hidden', !toRadar);
  $('#mode-toggle-radar')?.classList.toggle('radar-active', toRadar);
  R.graph?.setVisible(toRadar);

  if (persist) {
    await persistLastMode(toRadar ? 'radar' : 'orchestrator');
  }

  if (toRadar) {
    await refreshSnapshot(true);
    startRadarStream();
  } else {
    stopRadarStream();
  }
}

function startRadarStream() {
  stopRadarStream();
  const badge = $('#radar-live-badge');
  R.closeSse = openAuthenticatedSse('/api/radar/stream', {
    onOpen: () => {
      if (badge) {
        badge.textContent = '● EN VIVO';
        badge.classList.remove('disconnected');
      }
    },
    onEvent: () => {
      void refreshSnapshot(false);
    },
    onError: () => {
      if (badge) {
        badge.textContent = '○ RECONECTANDO';
        badge.classList.add('disconnected');
      }
    },
  });
  R.pollTimer = setInterval(() => {
    if (R.open) void refreshSnapshot(false);
  }, 4000);
}

function stopRadarStream() {
  if (R.closeSse) {
    R.closeSse();
    R.closeSse = null;
  }
  if (R.pollTimer) {
    clearInterval(R.pollTimer);
    R.pollTimer = null;
  }
}

async function refreshBadgeOnly() {
  try {
    const snap = await api('/api/radar/snapshot?window=15m');
    updateActiveBadge(snap);
  } catch { /* ignore while booting */ }
}

function updateActiveBadge(snap) {
  const activeCount = (snap?.sessions || []).filter((s) => s.active).length;
  const totalCount = (snap?.sessions || []).length;
  const dot = $('#mode-radar-dot');
  const count = $('#mode-radar-count');
  if (dot) dot.classList.toggle('live', activeCount > 0);
  if (count) count.textContent = activeCount > 0 ? `${activeCount} activos` : `${totalCount}`;
}

async function refreshSnapshot(autoFit) {
  try {
    const qs = new URLSearchParams({ window: R.window });
    if (R.provider) qs.set('provider', R.provider);
    if (R.workspace.trim()) qs.set('workspace', R.workspace.trim());
    const snap = await api(`/api/radar/snapshot?${qs.toString()}`);
    R.snapshot = snap;
    updateActiveBadge(snap);
    renderProviderChips(snap);
    renderCollisionBanner(snap);
    renderEmptyState(snap);
    renderFooterStats(snap);
    R.graph?.setData(snap, autoFit);
    renderInspector();
  } catch (err) {
    showNotice(`Radar: ${err.message}`, true);
  }
}

async function loadSessionDetail(sessionId) {
  try {
    R.sessionDetail = await api(`/api/radar/session/${encodeURIComponent(sessionId)}`);
    renderInspector();
  } catch { /* ignore */ }
}

function renderProviderChips(snap) {
  const host = $('#radar-provider-chips');
  if (!host) return;
  host.replaceChildren();

  const allBtn = element('button', `radar-chip${R.provider === '' ? ' selected' : ''}`);
  allBtn.type = 'button';
  allBtn.append('Todos ', element('span', 'radar-chip-count', String((snap.sessions || []).length)));
  allBtn.addEventListener('click', () => {
    R.provider = '';
    void refreshSnapshot(true);
  });
  host.append(allBtn);

  for (const src of snap.sources || []) {
    const meta = providerMeta(src.provider);
    const chip = element('button', `radar-chip${R.provider === src.provider ? ' selected' : ''}`);
    chip.type = 'button';
    const dot = element('span', 'radar-chip-dot');
    dot.style.background = src.detected ? meta.color : 'var(--subtle)';
    chip.append(
      dot,
      element('span', '', src.displayName),
      element('span', 'radar-chip-count', String(src.totalSessions || 0)),
    );
    chip.addEventListener('click', () => {
      R.provider = R.provider === src.provider ? '' : src.provider;
      void refreshSnapshot(true);
    });
    host.append(chip);
  }
}

function renderCollisionBanner(snap) {
  const banner = $('#radar-collision-banner');
  if (!banner) return;
  const collisions = snap.collisions || [];
  if (!collisions.length) {
    banner.classList.add('hidden');
    return;
  }
  banner.classList.remove('hidden');
  const first = collisions[0];
  banner.replaceChildren(
    element('span', '', `⚠ Colisión detectada: ${collisions.length} archivo(s) editados por múltiples agentes (${first.filePath})`),
  );
  const btn = element('button', 'radar-chip');
  btn.type = 'button';
  btn.textContent = 'Enfocar';
  btn.addEventListener('click', () => {
    const id = `file:${first.filePath}`;
    const node = (R.snapshot?.nodes || []).find((n) => n.id === id);
    if (node) {
      R.selectedNode = node;
      R.graph?.focusNode(id);
      renderInspector();
    }
  });
  banner.append(btn);
}

function renderEmptyState(snap) {
  const overlay = $('#radar-empty-overlay');
  if (!overlay) return;
  overlay.classList.toggle('hidden', (snap.nodes || []).length > 0);
}

function renderFooterStats(snap) {
  const stats = $('#radar-footer-stats');
  if (!stats) return;
  const active = (snap.sessions || []).filter((s) => s.active).length;
  const files = (snap.nodes || []).filter((n) => n.kind === 'file').length;
  const cmds = (snap.nodes || []).filter((n) => n.kind === 'command').length;
  stats.textContent = `Sesiones: ${(snap.sessions || []).length} (${active} activas) · Archivos: ${files} · Comandos: ${cmds} · Eventos: ${snap.totalEventsInWindow || 0}${snap.truncatedNodes ? ` · +${snap.truncatedNodes} nodos resumidos` : ''}`;
}

function renderInspector() {
  const body = $('#radar-inspector-body');
  if (!body) return;
  renderInspectorContent(body, {
    tab: R.inspectorTab,
    snapshot: R.snapshot,
    selectedNode: R.selectedNode,
    sessionDetail: R.sessionDetail,
    onFocusNode: (nodeId) => {
      const node = (R.snapshot?.nodes || []).find((n) => n.id === nodeId);
      if (!node) return;
      R.selectedNode = node;
      R.inspectorTab = 'detail';
      R.graph?.focusNode(nodeId);
      renderInspector();
      if (node.kind === 'session') void loadSessionDetail(node.id.replace(/^sess:/, ''));
    },
    onToggleProvider: async (provider, enabled) => {
      try {
        const res = await api('/api/radar/sources');
        const cfg = res.config;
        cfg.enabledProviders[provider] = enabled;
        await post('/api/radar/config', cfg);
        await refreshSnapshot(false);
      } catch (err) {
        showNotice(err.message, true);
      }
    },
    onClearHistory: async () => {
      const ok = await confirmDialog({
        title: 'Limpiar historial del Radar',
        message: 'Se eliminarán las sesiones y eventos almacenados en radar.db. Los archivos de tus proveedores externos nunca se modifican.',
        confirmText: 'Limpiar historial',
        danger: true,
      });
      if (!ok) return;
      try {
        await post('/api/radar/clear', { confirm: true });
        R.selectedNode = null;
        R.sessionDetail = null;
        await refreshSnapshot(true);
        showNotice('Historial del Radar limpiado.');
      } catch (err) {
        showNotice(err.message, true);
      }
    },
  });
}
