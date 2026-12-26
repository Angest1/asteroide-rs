/**
 * Radar mode controller. Independent of the Orchestrator (`D-005`..`D-009`).
 * Shows only live work by default. Six main views, five more in a menu (`D-013`).
 */
import { api, post } from '../api.js';
import { confirmDialog } from '../confirm.js';
import { $, element } from '../dom.js';
import { initRuntime, openAuthenticatedSse, persistLastMode } from '../runtime-bridge.js';
import { fmtCostCompact, fmtDurationCompact, fmtPercent, fmtTokens } from '../format.js';
import { onLocaleChange, t, tPlural } from '../i18n.js';
import { providerLogo } from '../brand-logos.js';
import { animateNumber } from '../metrics-view.js';
import { paintTokenGrid, dayKey } from '../token-grid.js';
import { setCanvasFocus } from '../fullscreen.js';
import { syncPipTheme } from '../pip-controls.js';
import { showNotice } from '../ui.js';
import { createLoop, FPS, Tween } from './radar-anim.js';
import { RadarCortex3DCanvas } from './radar-cortex3d.js';
import { RadarCouplingMatrixCanvas } from './radar-coupling.js';
import { RadarFeedView } from './radar-feed.js';
import { bindSummaryDetail } from './radar-summary.js';
import { bindAutoHideScroll, RadarLiveChat } from './radar-live-chat.js';
import { phaseLabel, providerMeta, RadarGraphCanvas } from './radar-graph.js';
import { actionIcon, nodeOps } from './radar-icons.js';
import { renderInspectorContent } from './radar-inspector.js';
import { fileNodeId, nodeName, normalizeSnapshot, preview } from './radar-model.js';
import { flash, morph } from './radar-morph.js';
import { RadarMatrixView } from './radar-matrix.js';
import { RadarMindMapCanvas } from './radar-mindmap.js';
import { renderOpsFloor } from './radar-opsfloor.js';
import { RadarPulseCanvas } from './radar-pulse.js';
import { RadarSankeyCanvas } from './radar-sankey.js';
import { RadarTelemetryConsole } from './radar-telemetry.js';
import { RadarTreemapCanvas } from './radar-treemap.js';

/** Order of the shortcuts: 1–5 main views, 6–0 the ones in the menu. The last one is `C`. */
const VIEW_KEYS = ['graph', 'opsfloor', 'matrix', 'coupling', 'telemetry', 'mindmap', 'treemap', 'sankey', 'pulse', 'cortex3d', 'feed'];

const VIEW_ICONS = {
  graph: 'compass',
  opsfloor: 'bot',
  matrix: 'clock',
  coupling: 'alert',
  telemetry: 'checklist',
  mindmap: 'sparkles',
  treemap: 'folder',
  sankey: 'layers',
  pulse: 'activity',
  cortex3d: 'globe',
  feed: 'message',
};
const TOKEN_WEEKS = 18;

const ZOOMABLE_VIEWS = new Set(['graph', 'cortex3d', 'mindmap']);
const LEGEND_VIEWS = new Set(['graph', 'cortex3d', 'mindmap', 'treemap', 'coupling']);

let savedView = localStorage.getItem('asteroide.radarView') || 'graph';
if (savedView === 'orbital') savedView = 'cortex3d';

const R = {
  open: false,
  window: 'live',
  liveOnly: true,
  viewMode: savedView,
  provider: '',
  workspace: '',
  inspectorTab: 'chat',
  snapshot: null,
  selectedNode: null,
  sessionDetail: null,
  sessionError: false,
  loading: false,
  reloadAfter: false,
  failed: false,
  graph: null,
  cortex3d: null,
  sankey: null,
  mindmap: null,
  matrix: null,
  treemap: null,
  coupling: null,
  pulse: null,
  telemetry: null,
  feed: null,
  liveChat: null,
  closeSse: null,
  pollTimer: null,
  initialized: false,
};

if (!VIEW_KEYS.includes(R.viewMode)) R.viewMode = 'graph';

function handleSelectNode(node) {
  R.selectedNode = node;
  R.sessionDetail = null;
  R.sessionError = false;
  // Selecting a file/command opens Actividad; selecting an agent while on Chat filters Chat.
  if (node && !(R.inspectorTab === 'chat' && node.kind === 'session')) setInspectorTab('detail');
  if (node) R.liveChat?.wake();
  R.liveChat?.follow(node);
  $('#radar-inspector-body')?.scrollTo(0, 0);
  renderInspector();
  void loadSessionDetail();
}

function handleHoverNode(node, sx, sy) {
  const tip = $('#radar-tooltip');
  if (!tip) return;
  if (!node) {
    tip.classList.add('hidden');
    return;
  }
  tip.classList.remove('hidden');
  tip.replaceChildren(
    element('strong', '', nodeName(node)),
    element('div', 'muted', [node.phase ? phaseLabel(node.phase) : '', node.eventCount ? tPlural('graph.eventsCount', node.eventCount) : ''].filter(Boolean).join(' · ')),
    node.fullPath || node.subtitle ? element('div', 'radar-mono radar-clip-4', preview(node.fullPath || node.subtitle)) : '',
  );
  // Keep it inside the stage.
  const stage = tip.parentElement.getBoundingClientRect();
  const box = tip.getBoundingClientRect();
  tip.style.left = `${Math.round(Math.max(0, Math.min(sx, stage.width - box.width - 16)))}px`;
  tip.style.top = `${Math.round(Math.max(0, Math.min(sy, stage.height - box.height - 16)))}px`;
}

export function initRadarMode() {
  if (R.initialized) return;
  R.initialized = true;

  const graphCanvas = $('#radar-canvas');
  const cortex3dCanvas = $('#radar-cortex3d-canvas');
  const sankeyCanvas = $('#radar-sankey-canvas');
  const mindmapCanvas = $('#radar-mindmap-canvas');
  const matrixCanvas = $('#radar-matrix-canvas');
  const heatmapHost = $('#radar-heatmap-grid');
  const treemapCanvas = $('#radar-treemap-canvas');
  const couplingCanvas = $('#radar-coupling-canvas');
  const pulseCanvas = $('#radar-pulse-canvas');
  const telemetryHost = $('#radar-view-telemetry');
  if (!graphCanvas) return;
  decorateChrome();

  const callbacks = {
    onSelectNode: handleSelectNode,
    onHoverNode: handleHoverNode,
  };

  R.graph = new RadarGraphCanvas(graphCanvas, callbacks);
  if (cortex3dCanvas) R.cortex3d = new RadarCortex3DCanvas(cortex3dCanvas, callbacks);
  if (sankeyCanvas) R.sankey = new RadarSankeyCanvas(sankeyCanvas, callbacks);
  if (mindmapCanvas) R.mindmap = new RadarMindMapCanvas(mindmapCanvas, callbacks);
  if (matrixCanvas) R.matrix = new RadarMatrixView(matrixCanvas, heatmapHost, callbacks);
  if (treemapCanvas) R.treemap = new RadarTreemapCanvas(treemapCanvas, callbacks);
  if (couplingCanvas) R.coupling = new RadarCouplingMatrixCanvas(couplingCanvas, callbacks);
  if (pulseCanvas) R.pulse = new RadarPulseCanvas(pulseCanvas, callbacks);
  if (telemetryHost) R.telemetry = new RadarTelemetryConsole(telemetryHost, { onSelectNode: handleSelectNode });

  const feedHost = $('#radar-view-feed');
  if (feedHost) {
    R.feed = new RadarFeedView(feedHost, {
      // The panel shows the agent of the chosen conversation, also when it is not in the graph now.
      onSession: (s) => handleSelectNode(s?.radarSessionId ? { id: `sess:${s.radarSessionId}`, kind: 'session', label: s.title } : null),
      onChange: () => {
        if (R.snapshot) renderProviderChips(R.snapshot);
      },
    });
  }

  const liveHost = $('#radar-live-chat');
  const inspectorPanel = $('#radar-inspector');
  if (liveHost && inspectorPanel) {
    bindAutoHideScroll($('#radar-inspector-body'));
    R.liveChat = new RadarLiveChat(liveHost, inspectorPanel, $('#radar-chat-btn'), {
      onPick: (s) => {
        const id = `sess:${s.radarSessionId || s.id}`;
        const node = R.snapshot?.nodes?.find((n) => n.id === id);
        handleSelectNode(node || { id, kind: 'session', label: s.title });
        if (node) R.graph?.focusNode(id);
      },
      onAll: clearSelection,
      onOpen: openChat,
      onInset: (inset) => {
        const workspace = $('#radar-workspace');
        workspace?.style.setProperty('--radar-panel-inset', `${Math.round(inset.left || 0)}px`);
        workspace?.style.setProperty('--radar-kpi-inset', `${Math.round(inset.reserved || 0)}px`);
        R.graph?.setInset(inset);
        R.mindmap?.setInset?.(inset);
      },
      onMode: () => syncLiveChat(),
    });
  }

  // Top-bar mode toggles
  $('#mode-toggle-radar')?.addEventListener('click', () => void setAppMode('radar'));
  $('#radar-back-orchestrator')?.addEventListener('click', () => void setAppMode('orchestrator'));

  bindViewSwitcher();

  // Keyboard shortcuts: Ctrl+Shift+G switches mode, 1-0 change the view, L toggles live
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'g') {
      e.preventDefault();
      void setAppMode(R.open ? 'orchestrator' : 'radar');
      return;
    }
    if (!R.open) return;
    const tag = (e.target?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.ctrlKey || e.metaKey || e.altKey || document.querySelector('dialog[open]')) return;
    if (e.key >= '1' && e.key <= '9') {
      setRadarViewMode(VIEW_KEYS[Number(e.key) - 1]);
    } else if (e.key === '0') {
      setRadarViewMode(VIEW_KEYS[9]);
    } else if (e.key.toLowerCase() === 'l') {
      toggleLiveOnly(!R.liveOnly);
    } else if (e.key.toLowerCase() === 'c') {
      setRadarViewMode('feed');
    }
  });

  // KPI floating HUD toggle (`D-039`, persisted in localStorage)
  const kpiStrip = $('#radar-kpi-strip');
  const kpiToggle = $('#radar-kpi-toggle');
  if (kpiStrip && kpiToggle) {
    const applyKpiHud = (visible) => {
      kpiStrip.classList.toggle('is-kpi-hidden', !visible);
      kpiToggle.setAttribute('aria-pressed', String(visible));
    };
    const saved = localStorage.getItem('asteroide.radar.kpiHudVisible');
    applyKpiHud(saved !== '0');
    kpiToggle.addEventListener('click', () => {
      const next = kpiStrip.classList.contains('is-kpi-hidden');
      applyKpiHud(next);
      try { localStorage.setItem('asteroide.radar.kpiHudVisible', next ? '1' : '0'); } catch {}
    });
  }

  // Empty state quick CTA to view 24h history
  $('#radar-empty-show-history')?.addEventListener('click', () => {
    R.liveOnly = false;
    R.window = '24h';
    syncFilterControls();
    void refreshSnapshot(true);
  });

  // Window buttons
  for (const btn of document.querySelectorAll('.radar-window-btn[data-window]')) {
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
    clearTimeout(R.filterTimer);
    R.filterTimer = setTimeout(() => void refreshSnapshot(true), 250);
  });

  // Zoom / Fit / Refresh / Theme
  $('#radar-zoom-in')?.addEventListener('click', () => activeCanvasView()?.zoomBy?.(1.2));
  $('#radar-zoom-out')?.addEventListener('click', () => activeCanvasView()?.zoomBy?.(0.83));
  $('#radar-zoom-fit')?.addEventListener('click', () => activeCanvasView()?.fitToView?.());
  document.querySelector('.radar-stage')?.addEventListener('radar-autoframe', syncFrameButton);
  $('#radar-refresh-btn')?.addEventListener('click', () => void refreshSnapshot(false));
  window.addEventListener('asteroide:theme-changed', () => {
    renderActiveVisualizer(false);
    sparkline?.start();
  });

  // Inspector tabs (all live inside the unified floating left panel)
  for (const tabBtn of document.querySelectorAll('.radar-ins-tab')) {
    tabBtn.addEventListener('click', () => {
      if (tabBtn.dataset.insTab === 'detail' && R.inspectorTab !== 'chat') {
        R.selectedNode = null;
        R.liveChat?.follow(null);
      }
      if (R.liveChat && !R.liveChat.on) R.liveChat.setMode('fixed');
      setInspectorTab(tabBtn.dataset.insTab || 'chat');
      R.liveChat?.wake();
      renderInspector();
    });
  }

  bindArrowKeys($('.radar-inspector-tabs'), '.radar-ins-tab');
  $('#radar-inspector-back')?.addEventListener('click', clearSelection);

  syncFilterControls();
  setRadarViewMode(R.viewMode);
  onLocaleChange(() => {
    if (R.snapshot) {
      renderKpiStrip(R.snapshot);
      renderCollisionBanner(R.snapshot);
      renderActiveVisualizer(false);
      renderInspector();
    }
  });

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

function clearSelection() {
  R.graph?.clearSelection();
  R.mindmap?.clearSelection();
  R.cortex3d?.clearSelection();
  handleSelectNode(null);
}

/** Opens the whole chat, on one conversation or on all of them. */
function openChat(sessionId) {
  setRadarViewMode('feed');
  if (sessionId) R.feed?.openSession(sessionId);
}

/** Icons of the view tabs, the views menu and the summary cards. */
function decorateChrome() {
  for (const tab of document.querySelectorAll('.radar-view-tabs [data-radar-view]')) {
    tab.prepend(actionIcon(VIEW_ICONS[tab.dataset.radarView]));
  }
  for (const item of document.querySelectorAll('.radar-more-item')) {
    item.querySelector('strong').prepend(actionIcon(VIEW_ICONS[item.dataset.radarView]));
  }
  bindSummaryDetail($('#radar-kpi-strip'));
  for (const label of document.querySelectorAll('.radar-kpi-label[data-icon]')) {
    label.prepend(actionIcon(label.dataset.icon));
  }
}

/** Tabs move with the arrow keys and keep a single tab stop. */
function bindArrowKeys(host, selector) {
  host?.addEventListener('keydown', (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    const tabs = [...host.querySelectorAll(selector)];
    const next = tabs[(tabs.indexOf(document.activeElement) + step + tabs.length) % tabs.length];
    e.preventDefault();
    next.focus();
    next.click();
  });
}

function bindViewSwitcher() {
  for (const btn of document.querySelectorAll('[data-radar-view]')) {
    btn.addEventListener('click', () => {
      setRadarViewMode(btn.dataset.radarView);
      toggleMoreMenu(false);
    });
  }
  bindArrowKeys($('.radar-view-tabs'), '.radar-view-btn');

  const more = $('#radar-more-btn');
  const menu = $('#radar-more-menu');
  more?.addEventListener('click', () => toggleMoreMenu(menu.classList.contains('hidden')));
  menu?.addEventListener('keydown', (e) => {
    const items = [...menu.querySelectorAll('.radar-more-item')];
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (step) {
      e.preventDefault();
      items[(items.indexOf(document.activeElement) + step + items.length) % items.length].focus();
    } else if (e.key === 'Escape') {
      e.stopPropagation();
      toggleMoreMenu(false);
      more.focus();
    }
  });
  document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest?.('.radar-more')) toggleMoreMenu(false);
  });
}

function toggleMoreMenu(open) {
  const menu = $('#radar-more-menu');
  if (!menu || menu.classList.contains('hidden') === !open) return;
  menu.classList.toggle('hidden', !open);
  $('#radar-more-btn').setAttribute('aria-expanded', String(open));
  if (open) (menu.querySelector('[aria-checked="true"]') || menu.firstElementChild).focus();
}

function syncLiveChat() {
  if (!R.liveChat) return;
  const inFeed = R.viewMode === 'feed';
  R.liveChat.setPanelState({
    panelOpen: R.open && !inFeed,
    chatActive: R.inspectorTab === 'chat',
  });
}

function setInspectorTab(tab) {
  R.inspectorTab = tab;
  $('#radar-inspector-chat')?.classList.toggle('hidden', tab !== 'chat');
  $('#radar-inspector-body')?.classList.toggle('hidden', tab === 'chat');
  for (const t of document.querySelectorAll('.radar-ins-tab')) {
    const active = t.dataset.insTab === tab;
    t.classList.toggle('active', active);
    t.setAttribute('aria-selected', String(active));
    t.tabIndex = active ? 0 : -1;
  }
  syncLiveChat();
}

function activeCanvasView() {
  if (R.viewMode === 'cortex3d') return R.cortex3d;
  if (R.viewMode === 'mindmap') return R.mindmap;
  return R.graph;
}

function syncVisualizerVisibility() {
  R.graph?.setVisible(R.open && R.viewMode === 'graph');
  R.cortex3d?.setVisible(R.open && R.viewMode === 'cortex3d');
  R.sankey?.setVisible(R.open && R.viewMode === 'sankey');
  R.mindmap?.setVisible(R.open && R.viewMode === 'mindmap');
  R.matrix?.setVisible(R.open && R.viewMode === 'matrix');
  R.treemap?.setVisible(R.open && R.viewMode === 'treemap');
  R.coupling?.setVisible(R.open && R.viewMode === 'coupling');
  R.pulse?.setVisible(R.open && R.viewMode === 'pulse');
  R.feed?.setVisible(R.open && R.viewMode === 'feed');
  syncLiveChat();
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
  for (const b of document.querySelectorAll('.radar-window-btn[data-window]')) {
    const active = b.dataset.window === R.window;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', String(active));
  }
}

export function setRadarViewMode(mode) {
  if (!VIEW_KEYS.includes(mode)) return;
  R.viewMode = mode;
  localStorage.setItem('asteroide.radarView', mode);
  $('#radar-workspace').dataset.view = mode;

  for (const b of document.querySelectorAll('.radar-view-tabs .radar-view-btn')) {
    const active = b.dataset.radarView === mode;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', String(active));
    b.tabIndex = active ? 0 : -1;
  }
  let extra = '';
  for (const item of document.querySelectorAll('.radar-more-item')) {
    const active = item.dataset.radarView === mode;
    item.setAttribute('aria-checked', String(active));
    if (active) extra = item.querySelector('strong').textContent.trim();
  }
  $('#radar-more-btn')?.classList.toggle('active', Boolean(extra));
  const moreLabel = $('#radar-more-label');
  if (moreLabel) moreLabel.textContent = extra || 'Más vistas';
  // A view from the menu leaves the tabs without a selected one: the first stays reachable.
  if (extra) $('.radar-view-tabs .radar-view-btn').tabIndex = 0;

  for (const key of VIEW_KEYS) {
    const panel = $(`#radar-view-${key}`);
    if (!panel) continue;
    const isTarget = key === mode;
    panel.classList.toggle('hidden', !isTarget);
    if (isTarget) {
      panel.classList.remove('radar-panel-enter');
      void panel.offsetWidth;
      panel.classList.add('radar-panel-enter');
    }
  }

  $('#radar-hud-zoom')?.classList.toggle('hidden', !ZOOMABLE_VIEWS.has(mode));
  syncFrameButton();
  // On phones the tabs scroll: keep the current one in sight.
  document.querySelector('.radar-view-tabs .radar-view-btn.active')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  $('#radar-legend')?.classList.toggle('hidden', !LEGEND_VIEWS.has(mode));
  $('#radar-tooltip')?.classList.add('hidden');

  syncVisualizerVisibility();
  if (R.snapshot) {
    renderEmptyState(R.snapshot);
    renderProviderChips(R.snapshot);
  }
  renderActiveVisualizer(true);
}

export async function setAppMode(mode, persist = true) {
  const toRadar = mode === 'radar';
  R.open = toRadar;
  $('#radar-workspace')?.classList.toggle('hidden', !toRadar);
  // What the radar covers is not drawn, so it does not spend processor or graphics memory.
  document.body.classList.toggle('radar-open', toRadar);
  $('#mode-toggle-radar')?.classList.toggle('radar-active', toRadar);

  if (!toRadar) void setCanvasFocus(false);
  syncVisualizerVisibility();
  if (toRadar) sparkline?.start();
  else sparkline?.stop();

  if (persist) {
    await persistLastMode(toRadar ? 'radar' : 'orchestrator');
  }

  if (toRadar) {
    startRadarStream();
    await refreshSnapshot(true);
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
        badge.textContent = 'Conectado';
        badge.classList.remove('disconnected');
      }
    },
    onEvent: () => {
      R.liveChat?.wake();
      // Many events can arrive together: one refresh is enough.
      R.eventTimer ??= setTimeout(() => {
        R.eventTimer = null;
        if (R.open) void refreshSnapshot(false);
      }, 500);
    },
    onError: () => {
      if (badge) {
        badge.textContent = 'Reconectando…';
        badge.classList.add('disconnected');
      }
    },
  });
  R.pollTimer = setInterval(() => {
    if (!R.open) return;
    void refreshSnapshot(false);
    void refreshTokens();
  }, 3500);
  void refreshTokens();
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
  if (count) count.textContent = String(activeCount);
}

async function refreshTokens() {
  if (Date.now() - (R.tokensAt || 0) < 10_000) return;
  R.tokensAt = Date.now();
  try {
    const usage = await api('/api/usage');
    const byDay = usage.byDay || {};
    const today = new Date();
    const week = Array.from({ length: 7 }, (_, i) => byDay[dayKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - i))] || 0)
      .reduce((a, b) => a + b, 0);
    setKpi('#kpi-tokens-today', byDay[dayKey(today)] || 0, fmtTokens);
    setText('#kpi-tokens-week', `${fmtTokens(week)} en 7 días`);
    const complete = usage.progress?.complete;
    setText('#kpi-tokens-total', complete
      ? `${fmtTokens(usage.total.totalTokens)} en total, sin caché leída`
      : `leyendo historial: ${usage.progress?.sourcesDone || 0} de ${usage.progress?.sourcesTotal || '…'}`);
    const grid = $('#kpi-token-grid');
    if (grid) {
      const range = paintTokenGrid(grid, byDay, TOKEN_WEEKS);
      setText('#kpi-token-grid-total', `${fmtTokens(range.total)} en ${range.activeDays} días activos`);
    }
  } catch { /* the snapshot already reports a lost connection */ }
}

/** One request at a time: a slow answer never overwrites a newer one. */
async function refreshSnapshot(autoFit) {
  R.fitNext = R.fitNext || autoFit;
  if (R.loading) {
    R.reloadAfter = true;
    return;
  }
  R.loading = true;
  try {
    const qs = new URLSearchParams({ window: R.window, liveOnly: R.liveOnly ? '1' : '0' });
    if (R.provider) qs.set('provider', R.provider);
    if (R.workspace.trim()) qs.set('workspace', R.workspace.trim());
    const snap = normalizeSnapshot(await api(`/api/radar/snapshot?${qs.toString()}`));
    const fit = R.fitNext;
    R.fitNext = false;
    R.failed = false;
    R.snapshot = snap;
    updateActiveBadge(snap);
    renderKpiStrip(snap);
    renderProviderChips(snap);
    renderCollisionBanner(snap);
    renderEmptyState(snap);
    renderFooterStats(snap);
    renderActiveVisualizer(fit);
    renderInspector();
    void loadSessionDetail();
  } catch (err) {
    // Tell it once, not on every poll.
    if (!R.failed) showNotice(`El radar no pudo actualizarse: ${err.message}`, true);
    R.failed = true;
  } finally {
    R.loading = false;
    if (R.reloadAfter) {
      R.reloadAfter = false;
      void refreshSnapshot(false);
    }
  }
}

/** The frame button shows whether the view keeps framing by itself. */
function syncFrameButton() {
  const on = activeCanvasView()?.frame?.on !== false;
  const btn = $('#radar-zoom-fit');
  btn?.setAttribute('aria-pressed', String(on));
  if (btn) btn.title = on ? 'Encuadre automático activo' : 'Volver al encuadre automático';
}

function renderActiveVisualizer(autoFit) {
  if (R.viewMode === 'feed') R.feed?.setFilters({ provider: R.provider, workspace: R.workspace });
  R.liveChat?.setFilters({ provider: R.provider, workspace: R.workspace });
  if (!R.snapshot) return;
  if (R.viewMode === 'graph') {
    R.graph?.setData(R.snapshot, autoFit);
  } else if (R.viewMode === 'cortex3d') {
    R.cortex3d?.setData(R.snapshot);
  } else if (R.viewMode === 'sankey') {
    R.sankey?.setData(R.snapshot);
  } else if (R.viewMode === 'mindmap') {
    R.mindmap?.setData(R.snapshot, autoFit);
  } else if (R.viewMode === 'opsfloor') {
    const host = $('#radar-view-opsfloor');
    if (host) renderOpsFloor(host, R.snapshot, { selectedId: R.selectedNode?.id, onSelectNode: handleSelectNode });
  } else if (R.viewMode === 'matrix') {
    R.matrix?.setData(R.snapshot, R.selectedNode?.id);
  } else if (R.viewMode === 'treemap') {
    R.treemap?.setData(R.snapshot);
  } else if (R.viewMode === 'coupling') {
    R.coupling?.setData(R.snapshot);
  } else if (R.viewMode === 'pulse') {
    R.pulse?.setData(R.snapshot);
  } else if (R.viewMode === 'telemetry') {
    R.telemetry?.setData(R.snapshot);
  }
}

function setText(selector, text) {
  const node = $(selector);
  if (node && node.textContent !== text) {
    node.textContent = text;
    node.title = text;
  }
}

/** A figure that rolls to its new value and lights up its card when it changes. */
function setKpi(selector, value, formatter = String) {
  const node = $(selector);
  if (!node) return;
  const before = node.dataset.rawVal;
  if (before !== undefined && Number(before) !== value) flash(node.closest('.radar-kpi-card'));
  animateNumber(node, value, formatter);
}

function renderKpiStrip(snap) {
  const s = snap?.stats || {};
  const nodes = snap?.nodes || [];
  const base = (path) => String(path || '').split(/[\\/]/).pop();

  setKpi('#kpi-active-agents', s.activeSessions ?? 0);
  setText('#kpi-total-sessions', `de ${s.totalSessions ?? 0} en ${R.liveOnly ? 'pantalla' : 'el periodo'}`);
  const byProvider = new Map();
  for (const sess of snap?.sessions || []) {
    if (sess.active) byProvider.set(sess.provider, (byProvider.get(sess.provider) || 0) + 1);
  }
  const logos = $('#kpi-agent-providers');
  if (logos) {
    morph(logos, byProvider.size
      ? [...byProvider].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([provider, count]) => {
        const item = element('span', 'radar-kpi-logo');
        item.dataset.key = provider;
        item.title = `${providerMeta(provider).label}: ${count}`;
        const n = element('span', '', String(count));
        n.dataset.flash = '';
        item.append(providerLogo(provider), n);
        return item;
      })
      : [element('span', 'muted', 'Sin agentes en marcha')]);
  }

  const running = nodes.filter((n) => n.kind === 'command' && n.running).sort((a, b) => b.lastActivityMs - a.lastActivityMs);
  const background = running.filter((n) => n.subtitle === 'background').length;
  setKpi('#kpi-running', running.length);
  setText('#kpi-commands', `${s.commandsRun || 0} ${R.liveOnly ? 'en 3 min' : 'en el periodo'}${background ? ` · ${background} en 2º plano` : ''}`);
  setText('#kpi-running-command', running.length ? nodeName(running[0]) : 'Nada ejecutándose');

  setKpi('#kpi-files-edited', (s.filesEdited || 0) + (s.filesWritten || 0));
  setText('#kpi-files-read', `${s.filesRead || 0} lecturas · ${s.filesDeleted || 0} borrados`);
  const ops = nodeOps(snap?.edges);
  const edited = nodes
    .filter((n) => n.kind === 'file' && (ops.get(n.id)?.has('edit') || ops.get(n.id)?.has('write')))
    .sort((a, b) => b.lastActivityMs - a.lastActivityMs)[0];
  setText('#kpi-last-file', edited ? `Último: ${edited.label}` : 'Sin ediciones');

  setKpi('#kpi-collisions', s.collisionCount || 0);
  $('#kpi-collisions')?.classList.toggle('tone-del', (s.collisionCount || 0) > 0);
  setText('#kpi-collision-file', snap?.collisions?.length ? base(snap.collisions[0].filePath) : 'Sin choques');

  setKpi('#kpi-events-min', Math.round((s.eventsPerMinute || 0) * 10), (v) => (v / 10).toFixed(1));
  const buckets = s.activityBuckets || [];
  const peak = buckets.length ? Math.max(...buckets) : 0;
  setText('#kpi-events-peak', peak ? `${peak} max` : '—');
  drawSparkline(buckets);

  // Telemetry Hub KPIs (`ADR-0009`): cache hit rate, accumulated cost, waiting_human, execution health.
  setText('#kpi-cache-hit', fmtPercent(s.cacheHitRatePct));
  setText(
    '#kpi-cache-detail',
    s.promptInputTokensWindow > 0
      ? t('kpi.cacheHitDetail', { read: fmtTokens(s.cacheReadTokensWindow || 0), total: fmtTokens(s.promptInputTokensWindow) })
      : t('kpi.cacheHitNone'),
  );

  setText('#kpi-cost', fmtCostCompact(s.totalCostUsd));
  setText(
    '#kpi-cost-detail',
    (s.totalCostUsd || 0) > 0
      ? t('kpi.costBreakdown', { root: fmtCostCompact(s.rootCostUsd), sub: fmtCostCompact(s.subagentCostUsd) })
      : t('kpi.costNone'),
  );

  const waitCount = s.waitingHumanSessions || 0;
  setText('#kpi-waiting-human', fmtDurationCompact(s.waitingHumanTotalMs || 0));
  $('#kpi-waiting-human')?.classList.toggle('tone-exec', waitCount > 0);
  setText(
    '#kpi-waiting-human-detail',
    waitCount > 0 ? t('kpi.waitingHumanActive', { count: waitCount }) : t('kpi.waitingHumanNone'),
  );

  const waitBanner = $('#radar-waiting-banner');
  if (waitBanner) {
    waitBanner.classList.toggle('hidden', waitCount === 0);
    if (waitCount > 0) waitBanner.textContent = t('graph.waitingBanner', { count: waitCount });
  }

  const failPct = fmtPercent(s.toolFailureRatePct ?? 0);
  setText('#kpi-health', failPct);
  $('#kpi-health')?.classList.toggle('tone-del', (s.toolFailuresTotal || 0) > 0 || (s.permissionDenials || 0) > 0);
  setText(
    '#kpi-health-sub',
    t('kpi.healthSummary', { denials: s.permissionDenials || 0, compactions: s.compactions || 0 }),
  );
  setText(
    '#kpi-health-detail',
    t('kpi.healthFailures', { failed: s.toolFailuresTotal || 0, total: s.toolCallsTotal || 0, pct: failPct }),
  );
}

/** Bars that grow to their new height; they are only drawn while they move. */
const spark = { buckets: [], tween: new Tween(7) };
let sparkline = null;

function drawSparkline(buckets) {
  spark.buckets = buckets;
  const canvas = $('#radar-sparkline');
  if (!canvas) return;
  sparkline ??= createLoop((now, dt) => paintSparkline(canvas, dt), () => R.open);
  if (R.open) sparkline.start();
}

function paintSparkline(canvas, dt) {
  const ctx = canvas.getContext('2d');
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h) return FPS.idle;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const buckets = spark.buckets;
  if (!buckets.length) return FPS.idle;
  const cs = getComputedStyle(document.documentElement);
  const accent = cs.getPropertyValue('--accent').trim() || '#60a5fa';
  const liveCol = cs.getPropertyValue('--diff-add').trim() || '#34d399';
  spark.tween.begin(dt);
  const { max } = spark.tween.to('max', { max: Math.max(1, ...buckets) }, { max: 1 });
  const barW = Math.max(2, (w - (buckets.length - 1) * 2) / buckets.length);

  buckets.forEach((v, idx) => {
    const { h: barH } = spark.tween.to(`b${idx}`, { h: Math.max(2, (v / max) * (h - 2)) }, { h: 2 });
    const x = idx * (barW + 2);
    ctx.fillStyle = idx >= buckets.length - 4 && v > 0 ? liveCol : accent;
    ctx.globalAlpha = v > 0 ? 0.86 : 0.22;
    ctx.fillRect(x, h - barH, barW, barH);
  });
  ctx.globalAlpha = 1;
  spark.tween.end();
  return spark.tween.moving ? FPS.live : FPS.idle;
}

/** History of the selected agent, kept fresh while it is on screen. */
async function loadSessionDetail() {
  const node = R.selectedNode;
  if (node?.kind !== 'session' || R.detailLoading === node.id) return;
  R.detailLoading = node.id;
  try {
    const detail = await api(`/api/radar/session/${encodeURIComponent(node.id.replace(/^sess:/, ''))}`);
    if (R.selectedNode?.id !== node.id) return;
    R.sessionDetail = { ...detail, session: normalizeSnapshot({ sessions: [detail.session] }).sessions[0] };
    R.sessionError = false;
  } catch {
    if (R.selectedNode?.id === node.id) R.sessionError = true;
  } finally {
    if (R.detailLoading === node.id) R.detailLoading = null;
  }
  renderInspector();
}

function renderProviderChips(snap) {
  const host = $('#radar-provider-chips');
  if (!host) return;

  const chip = (key, selected, parts, onPick) => {
    const node = element('button', `radar-chip${selected ? ' selected' : ''}`);
    node.type = 'button';
    node.dataset.key = key;
    node.setAttribute('aria-pressed', String(selected));
    node.append(...parts);
    node.onclick = onPick;
    return node;
  };
  const counter = (value) => {
    const node = element('span', 'radar-chip-count', String(value));
    node.dataset.flash = '';
    return node;
  };

  const inFeed = R.viewMode === 'feed' && R.feed;
  const chips = [chip('all', R.provider === '', [element('span', '', 'Todos'), counter(inFeed ? R.feed.count() : (snap.sessions || []).length)], () => {
    R.provider = '';
    void refreshSnapshot(true);
  })];
  for (const src of snap.sources || []) {
    if (!src.detected) continue;
    const shown = inFeed ? R.feed.count(src.provider) : R.liveOnly ? (src.activeSessions || 0) : (src.totalSessions || 0);
    const node = chip(src.provider, R.provider === src.provider, [providerLogo(src.provider), element('span', '', src.displayName), counter(shown)], () => {
      R.provider = R.provider === src.provider ? '' : src.provider;
      void refreshSnapshot(true);
    });
    node.classList.toggle('is-idle', !shown);
    node.title = `${src.displayName}: ${shown}`;
    node.setAttribute('aria-label', node.title);
    chips.push(node);
  }
  morph(host, chips);
}

function renderCollisionBanner(snap) {
  const banner = $('#radar-collision-banner');
  if (!banner) return;
  const collisions = snap.collisions || [];
  if (!collisions.length) {
    delete banner.dataset.text;
    banner.classList.add('hidden');
    return;
  }
  banner.classList.remove('hidden');
  const first = collisions[0];
  const message = element('span', 'radar-banner-text');
  message.append(actionIcon('alert'), `${collisions.length === 1 ? 'Varios agentes editan el mismo archivo' : `Varios agentes editan los mismos ${collisions.length} archivos`}: ${first.filePath}`);
  // The same warning is not rebuilt on every update, so it does not blink.
  if (banner.dataset.text === message.textContent) return;
  banner.dataset.text = message.textContent;
  banner.replaceChildren(message);
  const btn = element('button', 'radar-chip');
  btn.type = 'button';
  btn.textContent = 'Ver';
  btn.addEventListener('click', () => {
    const id = fileNodeId(first.filePath);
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
  // The log and the chat have their own empty message.
  const show = !hasAny && !['telemetry', 'feed'].includes(R.viewMode);
  overlay.classList.toggle('hidden', !show);

  const title = $('#radar-empty-title');
  const desc = $('#radar-empty-desc');
  const historyBtn = $('#radar-empty-show-history');
  const filtered = Boolean(R.provider || R.workspace.trim());
  if (R.liveOnly) {
    if (title) title.textContent = filtered ? 'Ningún agente en vivo con este filtro' : 'Ningún agente está trabajando ahora';
    if (desc) desc.textContent = 'Cuando un agente empiece una tarea, aparecerá aquí.';
  } else {
    if (title) title.textContent = filtered ? 'Nada coincide con este filtro' : 'Sin actividad en este periodo';
    if (desc) desc.textContent = filtered ? 'Cambia el proveedor o el texto del filtro.' : 'Elige un periodo más largo.';
  }
  historyBtn?.classList.toggle('hidden', !R.liveOnly);
}

function renderFooterStats(snap) {
  const stats = $('#radar-footer-stats');
  if (!stats) return;
  const active = snap.stats?.activeSessions ?? (snap.sessions || []).filter((s) => s.active).length;
  const files = (snap.nodes || []).filter((n) => n.kind === 'file').length;
  const cmds = (snap.nodes || []).filter((n) => n.kind === 'command').length;
  const text = `${(snap.sessions || []).length} agentes · ${active} en vivo · ${files} archivos · ${cmds} comandos${snap.truncatedNodes ? ` · ${snap.truncatedNodes} elementos sin mostrar` : ''}`;
  if (stats.textContent !== text) stats.textContent = text;
}

function renderInspector() {
  const body = $('#radar-inspector-body');
  if (!body) return;
  if (R.inspectorTab === 'chat') {
    $('#radar-inspector-back')?.classList.add('hidden');
    return;
  }
  $('#radar-inspector-back')?.classList.toggle('hidden', !R.selectedNode || R.inspectorTab !== 'detail');
  const heading = $('#radar-inspector-title');
  if (heading) heading.textContent = R.inspectorTab === 'sources' ? 'Fuentes' : R.inspectorTab === 'nodes' ? 'Lista' : R.selectedNode ? 'Detalle' : 'Actividad';
  renderInspectorContent(body, {
    tab: R.inspectorTab,
    snapshot: R.snapshot,
    selectedNode: R.selectedNode,
    sessionDetail: R.sessionDetail,
    sessionError: R.sessionError,
    onFocusNode: (nodeId) => {
      const node = (R.snapshot?.nodes || []).find((n) => n.id === nodeId);
      if (!node) return;
      handleSelectNode(node);
      activeCanvasView()?.focusNode?.(nodeId);
    },
    onOpenChat: openChat,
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
        title: 'Borrar el historial del radar',
        message: 'Se borran las sesiones y la actividad guardadas. No se tocan los archivos de los proveedores ni los contadores de tokens.',
        confirmText: 'Borrar historial',
        danger: true,
      });
      if (!ok) return;
      try {
        await post('/api/radar/clear', { confirm: true });
        R.selectedNode = null;
        R.sessionDetail = null;
        await refreshSnapshot(true);
        showNotice('Historial del radar borrado.');
      } catch (err) {
        showNotice(err.message, true);
      }
    },
  });
}
