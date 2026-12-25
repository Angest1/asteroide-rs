/**
 * Live Multi-Provider Agent Mission Control Controller.
 * Operates completely independently of the Orchestrator (`D-005`..`D-009`).
 * Defaults to `SOLO EN VIVO` (`liveOnly=true`) and supports 5 animated visualizers:
 * 1) Grafo Neural, 2) Radar Orbital, 3) Mission Floor, 4) Matrix & Timeline, 5) Telemetry Log.
 */
import { api, post } from '../api.js';
import { confirmDialog } from '../confirm.js';
import { $, element } from '../dom.js';
import { initRuntime, openAuthenticatedSse, persistLastMode } from '../runtime-bridge.js';
import { showNotice } from '../ui.js';
import { phaseLabel, providerMeta, RadarGraphCanvas } from './radar-graph.js';
import { renderInspectorContent } from './radar-inspector.js';
import { RadarMatrixView } from './radar-matrix.js';
import { renderOpsFloor } from './radar-opsfloor.js';
import { RadarOrbitalCanvas } from './radar-orbital.js';
import { RadarTelemetryConsole } from './radar-telemetry.js';

const VIEW_KEYS = ['graph', 'orbital', 'opsfloor', 'matrix', 'telemetry'];

const R = {
  open: false,
  window: 'live',
  liveOnly: true,
  viewMode: localStorage.getItem('asteroide.radarView') || 'graph',
  provider: '',
  workspace: '',
  inspectorTab: 'detail',
  snapshot: null,
  selectedNode: null,
  sessionDetail: null,
  graph: null,
  orbital: null,
  matrix: null,
  telemetry: null,
  closeSse: null,
  pollTimer: null,
  initialized: false,
};

if (!VIEW_KEYS.includes(R.viewMode)) R.viewMode = 'graph';

function handleSelectNode(node) {
  R.selectedNode = node;
  R.sessionDetail = null;
  if (node) R.inspectorTab = 'detail';
  renderInspector();
  if (node && node.kind === 'session') {
    const rawId = node.id.replace(/^sess:/, '');
    void loadSessionDetail(rawId);
  }
}

function handleHoverNode(node, sx, sy) {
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
    element('div', 'muted', `${(node.kind || 'node').toUpperCase()}${node.phase ? ` · ${phaseLabel(node.phase)}` : ''}${node.eventCount ? ` · ${node.eventCount} eventos` : ''}`),
    node.subtitle ? element('div', 'radar-mono', node.subtitle) : element('span', '', ''),
  );
}

export function initRadarMode() {
  if (R.initialized) return;
  R.initialized = true;

  const graphCanvas = $('#radar-canvas');
  const orbitalCanvas = $('#radar-orbital-canvas');
  const matrixCanvas = $('#radar-matrix-canvas');
  const heatmapHost = $('#radar-heatmap-grid');
  const telemetryHost = $('#radar-view-telemetry');
  if (!graphCanvas) return;

  R.graph = new RadarGraphCanvas(graphCanvas, {
    onSelectNode: handleSelectNode,
    onHoverNode: handleHoverNode,
  });

  if (orbitalCanvas) {
    R.orbital = new RadarOrbitalCanvas(orbitalCanvas, {
      onSelectNode: handleSelectNode,
      onHoverNode: handleHoverNode,
    });
  }

  if (matrixCanvas) {
    R.matrix = new RadarMatrixView(matrixCanvas, heatmapHost, {
      onSelectNode: handleSelectNode,
      onHoverNode: handleHoverNode,
    });
  }

  if (telemetryHost) {
    R.telemetry = new RadarTelemetryConsole(telemetryHost, {
      onSelectNode: handleSelectNode,
    });
  }

  // Top-bar mode toggles
  $('#mode-toggle-radar')?.addEventListener('click', () => void setAppMode('radar'));
  $('#radar-back-orchestrator')?.addEventListener('click', () => void setAppMode('orchestrator'));

  // 5-View Mission Control switcher
  for (const btn of document.querySelectorAll('.radar-view-btn')) {
    btn.addEventListener('click', () => {
      const next = btn.dataset.radarView;
      if (next) setRadarViewMode(next);
    });
  }

  // Keyboard shortcuts: Ctrl+Shift+G toggles Orchestrator <-> Radar; 1-5 switch views; L toggles Live Only
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'g') {
      e.preventDefault();
      void setAppMode(R.open ? 'orchestrator' : 'radar');
      return;
    }
    if (!R.open) return;
    const tag = (e.target?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    if (e.key >= '1' && e.key <= '5') {
      setRadarViewMode(VIEW_KEYS[Number(e.key) - 1]);
    } else if (e.key.toLowerCase() === 'l' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      toggleLiveOnly(!R.liveOnly);
    }
  });

  // SOLO EN VIVO toggle
  $('#radar-live-only-toggle')?.addEventListener('click', () => {
    toggleLiveOnly(!R.liveOnly);
  });

  // Empty state quick CTA to view 24h history
  $('#radar-empty-show-history')?.addEventListener('click', () => {
    R.liveOnly = false;
    R.window = '24h';
    syncFilterControls();
    void refreshSnapshot(true);
  });

  // Window buttons
  for (const btn of document.querySelectorAll('.radar-window-btn')) {
    btn.addEventListener('click', () => {
      const win = btn.dataset.window || 'live';
      R.window = win;
      R.liveOnly = win === 'live';
      syncFilterControls();
      void refreshSnapshot(true);
    });
  }

  // Workspace search filter
  $('#radar-workspace-filter')?.addEventListener('input', (e) => {
    R.workspace = e.target.value || '';
    void refreshSnapshot(false);
  });

  // Zoom / Fit / Refresh / Theme
  $('#radar-zoom-in')?.addEventListener('click', () => activeCanvasView()?.zoomBy?.(1.2));
  $('#radar-zoom-out')?.addEventListener('click', () => activeCanvasView()?.zoomBy?.(0.83));
  $('#radar-zoom-fit')?.addEventListener('click', () => activeCanvasView()?.fitToView?.());
  $('#radar-refresh-btn')?.addEventListener('click', () => void refreshSnapshot(false));
  $('#radar-theme-btn')?.addEventListener('click', () => {
    if (window.SWETheme) window.SWETheme.toggle();
    renderActiveVisualizer(false);
    drawSparkline(R.snapshot?.stats?.activityBuckets || []);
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

  syncFilterControls();
  setRadarViewMode(R.viewMode);

  // Initial runtime check: honor launchMode (`radar` from CLI / last mode preference `D-009`)
  void initRuntime().then(async (rt) => {
    const startRadar = rt.launchMode === 'radar' || /^\/(radar|observer)\b/i.test(window.location.pathname);
    if (startRadar) {
      await setAppMode('radar', false);
    } else {
      void refreshBadgeOnly();
      setInterval(() => {
        if (!R.open) void refreshBadgeOnly();
      }, 6000);
    }
  });
}

function activeCanvasView() {
  if (R.viewMode === 'orbital') return R.orbital;
  return R.graph;
}

function toggleLiveOnly(nextLiveOnly) {
  R.liveOnly = Boolean(nextLiveOnly);
  if (R.liveOnly) {
    R.window = 'live';
  } else if (R.window === 'live') {
    R.window = '24h';
  }
  syncFilterControls();
  void refreshSnapshot(true);
}

function syncFilterControls() {
  const toggle = $('#radar-live-only-toggle');
  if (toggle) {
    toggle.classList.toggle('active', R.liveOnly);
    toggle.setAttribute('aria-pressed', String(R.liveOnly));
  }
  for (const b of document.querySelectorAll('.radar-window-btn')) {
    b.classList.toggle('active', (b.dataset.window || '') === R.window);
  }
}

export function setRadarViewMode(mode) {
  if (!VIEW_KEYS.includes(mode)) return;
  R.viewMode = mode;
  localStorage.setItem('asteroide.radarView', mode);

  for (const b of document.querySelectorAll('.radar-view-btn')) {
    const active = b.dataset.radarView === mode;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', String(active));
  }

  for (const key of VIEW_KEYS) {
    $(`#radar-view-${key}`)?.classList.toggle('hidden', key !== mode);
  }

  const isCanvasView = mode === 'graph' || mode === 'orbital';
  $('#radar-hud-zoom')?.classList.toggle('hidden', !isCanvasView);
  $('#radar-legend')?.classList.toggle('hidden', !isCanvasView);
  $('#radar-tooltip')?.classList.add('hidden');

  // Pause inactive animation loops for low CPU
  R.graph?.setVisible(R.open && mode === 'graph');
  R.orbital?.setVisible(R.open && mode === 'orbital');
  R.matrix?.setVisible(R.open && mode === 'matrix');

  renderActiveVisualizer(true);
}

export async function setAppMode(mode, persist = true) {
  const toRadar = mode === 'radar';
  R.open = toRadar;
  $('#radar-workspace')?.classList.toggle('hidden', !toRadar);
  $('#mode-toggle-radar')?.classList.toggle('radar-active', toRadar);

  R.graph?.setVisible(toRadar && R.viewMode === 'graph');
  R.orbital?.setVisible(toRadar && R.viewMode === 'orbital');
  R.matrix?.setVisible(toRadar && R.viewMode === 'matrix');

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
  }, 3500);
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
    const snap = await api('/api/radar/snapshot?window=live&liveOnly=1');
    updateActiveBadge(snap);
  } catch { /* ignore while booting */ }
}

function updateActiveBadge(snap) {
  const activeCount = snap?.stats?.activeSessions ?? (snap?.sessions || []).filter((s) => s.active).length;
  const dot = $('#mode-radar-dot');
  const count = $('#mode-radar-count');
  if (dot) dot.classList.toggle('live', activeCount > 0);
  if (count) count.textContent = activeCount > 0 ? `${activeCount} en vivo` : '0';
}

async function refreshSnapshot(autoFit) {
  try {
    const qs = new URLSearchParams({
      window: R.window,
      liveOnly: R.liveOnly ? '1' : '0',
    });
    if (R.provider) qs.set('provider', R.provider);
    if (R.workspace.trim()) qs.set('workspace', R.workspace.trim());
    const snap = await api(`/api/radar/snapshot?${qs.toString()}`);
    R.snapshot = snap;
    updateActiveBadge(snap);
    renderKpiStrip(snap);
    renderProviderChips(snap);
    renderCollisionBanner(snap);
    renderEmptyState(snap);
    renderFooterStats(snap);
    renderActiveVisualizer(autoFit);
    renderInspector();
  } catch (err) {
    showNotice(`Radar: ${err.message}`, true);
  }
}

function renderActiveVisualizer(autoFit) {
  if (!R.snapshot) return;
  if (R.viewMode === 'graph') {
    R.graph?.setData(R.snapshot, autoFit);
  } else if (R.viewMode === 'orbital') {
    R.orbital?.setData(R.snapshot);
  } else if (R.viewMode === 'opsfloor') {
    const host = $('#radar-view-opsfloor');
    if (host) renderOpsFloor(host, R.snapshot, { selectedId: R.selectedNode?.id, onSelectNode: handleSelectNode });
  } else if (R.viewMode === 'matrix') {
    R.matrix?.setData(R.snapshot, R.selectedNode?.id);
  } else if (R.viewMode === 'telemetry') {
    R.telemetry?.setData(R.snapshot);
  }
}

function renderKpiStrip(snap) {
  const s = snap?.stats || {};
  const setText = (sel, txt) => {
    const el = $(sel);
    if (el) el.textContent = txt;
  };
  setText('#kpi-active-agents', String(s.activeSessions ?? 0));
  setText('#kpi-total-sessions', R.liveOnly ? 'trabajando ahora' : `de ${s.totalSessions ?? 0} en ventana`);
  setText('#kpi-events-min', Number(s.eventsPerMinute || 0).toFixed(1));
  setText('#kpi-files-edited', String((s.filesEdited || 0) + (s.filesWritten || 0)));
  setText('#kpi-files-read', `${s.filesRead || 0} lecturas`);
  setText('#kpi-commands', String(s.commandsRun || 0));

  const colEl = $('#kpi-collisions');
  if (colEl) {
    colEl.textContent = String(s.collisionCount || 0);
    colEl.classList.toggle('tone-del', (s.collisionCount || 0) > 0);
  }

  drawSparkline(s.activityBuckets || []);
}

function drawSparkline(buckets) {
  const canvas = $('#radar-sparkline');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  if (!buckets.length) return;
  const max = Math.max(1, ...buckets);
  const cs = getComputedStyle(document.documentElement);
  const accent = cs.getPropertyValue('--accent').trim() || '#60a5fa';
  const liveCol = cs.getPropertyValue('--diff-add').trim() || '#34d399';
  const barW = Math.max(2, (w - buckets.length * 2) / buckets.length);

  buckets.forEach((v, idx) => {
    const barH = Math.max(2, (v / max) * (h - 4));
    const x = idx * (barW + 2);
    const y = h - barH;
    ctx.fillStyle = idx >= buckets.length - 4 && v > 0 ? liveCol : accent;
    ctx.globalAlpha = v > 0 ? 0.9 : 0.22;
    ctx.fillRect(x, y, barW, barH);
  });
  ctx.globalAlpha = 1;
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
    const shownCount = R.liveOnly ? (src.activeSessions || 0) : (src.totalSessions || 0);
    chip.append(
      dot,
      element('span', '', src.displayName),
      element('span', 'radar-chip-count', String(shownCount)),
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
      handleSelectNode(node);
      activeCanvasView()?.focusNode?.(id);
    }
  });
  banner.append(btn);
}

function renderEmptyState(snap) {
  const overlay = $('#radar-empty-overlay');
  if (!overlay) return;
  const hasAny = (snap.sessions || []).length > 0 || (snap.nodes || []).length > 0;
  // Never block Telemetry Log with the canvas empty overlay
  const show = !hasAny && R.viewMode !== 'telemetry';
  overlay.classList.toggle('hidden', !show);

  const title = $('#radar-empty-title');
  const desc = $('#radar-empty-desc');
  const historyBtn = $('#radar-empty-show-history');
  if (R.liveOnly) {
    if (title) title.textContent = 'Sin agentes trabajando en este instante';
    if (desc) desc.textContent = 'Modo SOLO EN VIVO activo: en cuanto envíes una tarea en Claude Code, Codex, Antigravity, Copilot, Cursor u OpenCode, aparecerá aquí automáticamente en vivo.';
    historyBtn?.classList.remove('hidden');
  } else {
    if (title) title.textContent = 'Sin sesiones registradas en esta ventana';
    if (desc) desc.textContent = 'Prueba ampliar la ventana a 7d/30d o iniciar un agente en cualquiera de tus proveedores.';
    historyBtn?.classList.add('hidden');
  }
}

function renderFooterStats(snap) {
  const stats = $('#radar-footer-stats');
  if (!stats) return;
  const active = snap.stats?.activeSessions ?? (snap.sessions || []).filter((s) => s.active).length;
  const files = (snap.nodes || []).filter((n) => n.kind === 'file').length;
  const cmds = (snap.nodes || []).filter((n) => n.kind === 'command').length;
  const modeTag = R.liveOnly ? 'SOLO EN VIVO' : `Ventana ${R.window}`;
  stats.textContent = `${modeTag} · Sesiones: ${(snap.sessions || []).length} (${active} activas) · Archivos: ${files} · Comandos: ${cmds} · Eventos: ${snap.totalEventsInWindow || 0}${snap.truncatedNodes ? ` · +${snap.truncatedNodes} nodos resumidos` : ''}`;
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
      handleSelectNode(node);
      activeCanvasView()?.focusNode?.(nodeId);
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
