/**
 * Canvas-First Live Agent Radar controller (`D-024`, `D-039`..`D-041`, `ADR-0010`).
 * Full-viewport Radar stage + floating translucent left panel (Chat / Agentes / Uso / Actividad / Lista)
 * + integrated read-only Code tab + 9 secondary visualizers.
 */
import { openSettings } from '../settings-dialog.js';
import { S } from '../state.js';
import { api, post } from '../api.js';
import { $ } from '../dom.js';
import { initRuntime, openAuthenticatedSse } from '../runtime-bridge.js';
import { onLocaleChange, t } from '../i18n.js';
import { showNotice } from '../ui.js';
import {
  bindArrowKeys,
  bindRadarStageControls,
  decorateRadarChrome,
  LEGEND_VIEWS,
  renderNodeTooltip,
  syncWindowButtons,
  VIEW_KEYS,
  ZOOMABLE_VIEWS,
} from './radar-controls.js';
import { RadarCortex3DCanvas } from './radar-cortex3d.js';
import { RadarCouplingMatrixCanvas } from './radar-coupling.js';
import { RadarFeedView } from './radar-feed.js';
import { RadarGraphCanvas } from './radar-graph.js';
import { renderInspectorContent } from './radar-inspector.js';
import { bindAutoHideScroll, RadarLiveChat } from './radar-live-chat.js';
import { normalizeSnapshot, withPlans } from './radar-model.js';
import { syncMarks } from './status/agent-mark.js';
import { assignTraits } from './status/agent-traits.js';
import { MAX_AGENTS, recentAgents } from './status/agents-card.js';
import { StatusView } from './status/status-view.js';
import { RadarMatrixView } from './radar-matrix.js';
import { RadarMindMapCanvas } from './radar-mindmap.js';
import { renderOpsFloor } from './radar-opsfloor.js';
import { RadarPulseCanvas } from './radar-pulse.js';
import { RadarRightDrawer } from './radar-right-drawer.js';
import { RadarSankeyCanvas } from './radar-sankey.js';
import { RadarTelemetryConsole } from './radar-telemetry.js';
import { RadarTreemapCanvas } from './radar-treemap.js';
import {
  refreshRadarTokens,
  renderCollisionBanner,
  renderEmptyState,
  renderKpiStrip,
  renderProviderChips,
  startSparkline,
} from './radar-kpi.js';
import { syncFiltersLabel } from './radar-header.js';

let savedView = localStorage.getItem('asteroide.radarView') || 'graph';
if (!VIEW_KEYS.includes(savedView)) savedView = 'graph';

let onUpdateCallback = null;
let onViewChangeCallback = null;
let onOpenFileCallback = null;
let resolveFileCallback = null;
let onRightDrawerOpenCallback = null;

const R = {
  window: 'live',
  liveOnly: true,
  viewMode: savedView,
  inspectorTab: 'chat',
  provider: '',
  workspace: '',
  snapshot: null,
  plans: [],
  loading: false,
  reloadAfter: false,
  failed: false,
  fitNext: false,
  tokensAt: 0,
  tokensComplete: false,
  lastSnapSig: '',
  lastPollAt: 0,
  sseConnected: false,
  detailLoading: null,
  eventTimer: null,
  filterTimer: null,
  inset: { left: 0, right: 0, bottom: 0 },
  rightInset: 0,
  topInset: 0,
  graph: null,
  rightDrawer: null,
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
  status: null,
  closeSse: null,
  pollTimer: null,
  initialized: false,
};

function ensureVisualizer(mode) {
  const cb = { onSelectNode: handleSelectNode, onHoverNode: renderNodeTooltip };
  if (mode === 'graph' && !R.graph && $('#radar-canvas')) {
    R.graph = new RadarGraphCanvas($('#radar-canvas'), cb);
    R.graph.setInset(canvasInset());
  } else if (mode === 'cortex3d' && !R.cortex3d && $('#radar-cortex3d-canvas')) {
    R.cortex3d = new RadarCortex3DCanvas($('#radar-cortex3d-canvas'), cb);
    R.cortex3d.setInset(canvasInset());
  } else if (mode === 'sankey' && !R.sankey && $('#radar-sankey-canvas')) {
    R.sankey = new RadarSankeyCanvas($('#radar-sankey-canvas'), cb);
  } else if (mode === 'mindmap' && !R.mindmap && $('#radar-mindmap-canvas')) {
    R.mindmap = new RadarMindMapCanvas($('#radar-mindmap-canvas'), cb);
    R.mindmap.setInset(canvasInset());
  } else if (mode === 'matrix' && !R.matrix && $('#radar-matrix-canvas')) {
    R.matrix = new RadarMatrixView($('#radar-matrix-canvas'), $('#radar-heatmap-grid'), cb);
  } else if (mode === 'treemap' && !R.treemap && $('#radar-treemap-canvas')) {
    R.treemap = new RadarTreemapCanvas($('#radar-treemap-canvas'), cb);
  } else if (mode === 'coupling' && !R.coupling && $('#radar-coupling-canvas')) {
    R.coupling = new RadarCouplingMatrixCanvas($('#radar-coupling-canvas'), cb);
  } else if (mode === 'pulse' && !R.pulse && $('#radar-pulse-canvas')) {
    R.pulse = new RadarPulseCanvas($('#radar-pulse-canvas'), cb);
  } else if (mode === 'telemetry' && !R.telemetry && $('#radar-view-telemetry')) {
    R.telemetry = new RadarTelemetryConsole($('#radar-view-telemetry'), { onSelectNode: handleSelectNode });
  } else if (mode === 'feed' && !R.feed && $('#radar-view-feed')) {
    R.feed = new RadarFeedView($('#radar-view-feed'), {
      onSession: (s) => { if (s?.radarSessionId || s?.id) S.selectedSessionId = s.radarSessionId || s.id; onUpdateCallback?.(); },
      onChange: () => { if (R.snapshot) renderProviderChips(R.snapshot, R, () => void refreshRadarNow(true)); onUpdateCallback?.(); },
      onOpenFile: (fullPath, opts) => openFileInRightDrawer(fullPath, opts),
      resolveFile: (fullPath) => resolveFileCallback?.(fullPath),
    });
  }
}

function snapshotSignature(snap) {
  if (!snap) return '';
  const st = snap.stats || {};
  const nodes = (snap.nodes || []).map((n) => `${n.id}:${n.phase}:${n.active ? 1 : 0}:${n.running ? 1 : 0}:${n.collision ? 1 : 0}:${n.eventCount}:${n.lastActivityMs}:${n.subtitle || ''}:${n.label || ''}`).join(',');
  const edges = (snap.edges || []).map((e) => `${e.source}>${e.target}:${e.kind}:${e.weight}:${e.active ? 1 : 0}`).join(',');
  const sessions = (snap.sessions || []).map((s) => `${s.id}:${s.phase}:${s.active ? 1 : 0}:${s.lastActivityMs}:${s.currentAction || ''}:${s.usage?.totalTokens || 0}`).join(',');
  const sources = (snap.sources || []).map((s) => `${s.provider}:${s.detected ? 1 : 0}:${s.enabled ? 1 : 0}:${s.activeSessions}:${s.totalSessions}`).join(',');
  const topEv = snap.recentEvents?.[0];
  return [
    snap.windowLabel,
    snap.liveOnly ? 1 : 0,
    st.activeSessions,
    st.totalSessions,
    st.commandsRun,
    st.filesEdited,
    st.filesWritten,
    st.filesRead,
    st.collisionCount,
    st.eventsPerMinute,
    st.totalCostUsd,
    st.waitingHumanSessions,
    st.waitingHumanTotalMs,
    st.toolFailuresTotal,
    st.toolCallsTotal,
    st.permissionDenials,
    st.compactions,
    (st.activityBuckets || []).join('.'),
    topEv ? `${topEv.sessionId}:${topEv.timestampMs}:${topEv.status || ''}:${topEv.endedAtMs || ''}` : '',
    (snap.collisions || []).length,
    (snap.spans || []).length,
    nodes,
    edges,
    sessions,
    sources,
  ].join('|');
}

function activeCanvasView() {
  if (R.viewMode === 'cortex3d') return R.cortex3d;
  if (R.viewMode === 'mindmap') return R.mindmap;
  return R.graph;
}

const STATUS_TABS = ['agents', 'usage'];
const overCanvas = () => R.viewMode !== 'feed' && R.viewMode !== 'code';

/** Bring a tab of the side panel forward, showing the panel when it was put away. */
function openInspectorTab(tab) {
  if (R.liveChat && !R.liveChat.on) R.liveChat.setMode('fixed');
  setInspectorTab(tab);
  R.liveChat?.wake();
  renderFloatingInspector();
}

function initStatus(panel) {
  R.status = new StatusView($('#radar-inspector-body'), {
    openTab: () => {
      const seen = overCanvas() && !panel.classList.contains('is-off') && !panel.classList.contains('is-faded');
      return seen && STATUS_TABS.includes(R.inspectorTab) ? R.inspectorTab : '';
    },
    isHudVisible: () => !$('#radar-workspace')?.classList.contains('radar-focus'),
    getSnapshot: () => R.snapshot,
    wantsStrip: () => ZOOMABLE_VIEWS.has(R.viewMode),
    onStripSize: (bottom) => {
      if (bottom === R.topInset) return;
      R.topInset = bottom;
      pushCanvasInsets();
    },
    wantsPlans: () => R.viewMode === 'graph',
    onPlans: (plans) => {
      R.plans = plans;
      if (R.viewMode === 'graph') renderActiveVisualizer(false);
    },
    onFocusNode: (id) => focusRadarNodeById(id),
    onOpenFile: (fullPath, opts) => openFileInRightDrawer(fullPath, opts),
    onOpenTab: () => {
      if (!overCanvas()) setRadarViewMode('graph');
      openInspectorTab('usage');
    },
    onSettings: () => openSettings('sources'),
    onSource: async (provider, enabled) => {
      await post('/api/radar/source', { provider, enabled });
      await refreshRadarNow(false);
    },
  });
}

/** «Fuentes y límites» of the Settings menu. */
export function showRadarSources() { R.status?.showSources(); }

function syncLiveChat() {
  if (!R.liveChat) return;
  const hidePanel = R.viewMode === 'feed' || R.viewMode === 'code';
  R.liveChat.setPanelState({ panelOpen: !hidePanel, chatActive: R.inspectorTab === 'chat' });
}

function setInspectorTab(tab) {
  R.inspectorTab = tab;
  $('#radar-inspector-chat')?.classList.toggle('hidden', tab !== 'chat');
  $('#radar-inspector-body')?.classList.toggle('hidden', tab === 'chat');
  for (const btn of document.querySelectorAll('.radar-ins-tab')) {
    const active = btn.dataset.insTab === tab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
    btn.tabIndex = active ? 0 : -1;
  }
  syncLiveChat();
}

function renderFloatingInspector() {
  const host = $('#radar-inspector-body');
  if (!host) return;
  R.status?.sync();
  const titleEl = $('#radar-inspector-title');
  const backBtn = $('#radar-inspector-back');
  const hasNode = Boolean(S.selectedNode && R.inspectorTab === 'detail');
  backBtn?.classList.toggle('hidden', !hasNode);
  if (titleEl) titleEl.textContent = hasNode ? (S.selectedNode.label || t('radar.inspector.detail')) : t('radar.inspector.detail');
  if (R.inspectorTab === 'chat') return;
  if (STATUS_TABS.includes(R.inspectorTab)) { R.status?.render(); return; }

  renderInspectorContent(host, {
    tab: R.inspectorTab,
    snapshot: R.snapshot,
    selectedNode: S.selectedNode,
    sessionDetail: S.selectedSessionDetail,
    sessionError: S.selectedSessionError,
    onFocusNode: (id) => focusRadarNodeById(id),
    onOpenChat: (sessionId) => { setRadarViewMode('feed'); if (sessionId) R.feed?.openSession(sessionId); },
    onOpenFile: (fullPath, opts) => openFileInRightDrawer(fullPath, opts),
  });
}

/** Room that the floating panels take from the canvas views. */
function canvasInset() {
  return { left: R.inset.left || 0, right: R.rightInset || 0, bottom: R.inset.bottom || 0, top: R.topInset };
}

function pushCanvasInsets() {
  const inset = canvasInset();
  R.graph?.setInset(inset);
  R.mindmap?.setInset(inset);
  R.cortex3d?.setInset(inset);
}

/** The side panels changed: the usage card takes its new place first, because its height may change. */
function applyCanvasInsets() {
  const ws = $('#radar-workspace');
  ws?.style.setProperty('--radar-panel-inset', `${Math.round(R.inset.left || 0)}px`);
  ws?.style.setProperty('--radar-right-inset', `${Math.round(R.rightInset || 0)}px`);
  R.status?.renderStrip();
  pushCanvasInsets();
}

export function openFileInRightDrawer(fullPath, opts = {}) {
  if (!fullPath || !R.rightDrawer) {
    onOpenFileCallback?.(fullPath);
    return;
  }
  R.rightDrawer.openFile(fullPath, opts);
}

function handleSelectNode(node) {
  S.selectedNode = node;
  S.selectedSessionDetail = null;
  S.selectedSessionError = false;
  if (node?.kind === 'session' || node?.kind === 'subagent') {
    S.selectedSessionId = node.id.replace(/^sess:/, '');
  }
  if (node) {
    R.rightDrawer?.openNode(node);
  } else {
    R.rightDrawer?.close();
  }
  R.liveChat?.follow(node);
  renderFloatingInspector();
  void loadSessionDetail();
  onUpdateCallback?.();
}

async function loadSessionDetail() {
  const node = S.selectedNode;
  if (!node || (node.kind !== 'session' && node.kind !== 'subagent') || R.detailLoading === node.id) return;
  R.detailLoading = node.id;
  try {
    const id = node.id.replace(/^sess:/, '');
    const detail = await api(`/api/radar/session/${encodeURIComponent(id)}`);
    if (S.selectedNode?.id !== node.id) return;
    S.selectedSessionDetail = { ...detail, session: normalizeSnapshot({ sessions: [detail.session] }).sessions[0] };
    S.selectedSessionError = false;
  } catch {
    if (S.selectedNode?.id === node.id) S.selectedSessionError = true;
  } finally {
    if (R.detailLoading === node.id) R.detailLoading = null;
  }
  renderFloatingInspector();
  onUpdateCallback?.();
}

export function clearRadarSelection() {
  R.graph?.clearSelection();
  R.mindmap?.clearSelection();
  R.cortex3d?.clearSelection();
  R.rightDrawer?.close();
  S.selectedNode = null;
  S.selectedSessionDetail = null;
  R.liveChat?.follow(null);
  renderFloatingInspector();
  onUpdateCallback?.();
}

export function focusRadarSession(sessionId, focusCanvas = true) {
  if (!sessionId) {
    S.selectedSessionId = '';
    clearRadarSelection();
    R.feed?.pick('');
    return;
  }
  S.selectedSessionId = sessionId;
  const nodeId = `sess:${sessionId}`;
  const node = (R.snapshot?.nodes || []).find((n) => n.id === nodeId) || { id: nodeId, kind: 'session', label: sessionId };
  handleSelectNode(node);
  if (focusCanvas) activeCanvasView()?.focusNode?.(nodeId);
}

export function focusRadarNodeById(nodeId) {
  const node = (R.snapshot?.nodes || []).find((n) => n.id === nodeId);
  if (!node) return;
  handleSelectNode(node);
  activeCanvasView()?.focusNode?.(nodeId);
}

export function getRadarViewMode() { return R.viewMode; }

function syncVisualizerVisibility() {
  R.graph?.setVisible(R.viewMode === 'graph');
  R.cortex3d?.setVisible(R.viewMode === 'cortex3d');
  R.sankey?.setVisible(R.viewMode === 'sankey');
  R.mindmap?.setVisible(R.viewMode === 'mindmap');
  R.matrix?.setVisible(R.viewMode === 'matrix');
  R.treemap?.setVisible(R.viewMode === 'treemap');
  R.coupling?.setVisible(R.viewMode === 'coupling');
  R.pulse?.setVisible(R.viewMode === 'pulse');
  R.feed?.setVisible(R.viewMode === 'feed');
  syncLiveChat();
}

function syncFrameButton() {
  const on = activeCanvasView()?.frame?.on !== false;
  $('#radar-zoom-fit')?.setAttribute('aria-pressed', String(on));
}

/** The button of the other views takes the name of the one that is open. */
function syncMoreViews() {
  let extra = '';
  for (const item of document.querySelectorAll('.radar-more-item')) {
    const active = item.dataset.radarView === R.viewMode;
    item.setAttribute('aria-checked', String(active));
    if (active) extra = item.querySelector('strong')?.textContent?.trim() || '';
  }
  $('#radar-more-btn')?.classList.toggle('active', Boolean(extra));
  const moreLabel = $('#radar-more-label');
  if (moreLabel) moreLabel.textContent = extra || t('radar.tabs.more');
}

export function setRadarViewMode(mode) {
  if (!VIEW_KEYS.includes(mode)) return;
  // The right panel floats over the view it was opened from: it would cover the next one.
  if (mode !== R.viewMode) onRightDrawerOpenCallback?.(false);
  R.viewMode = mode;
  ensureVisualizer(mode);
  S.centerView = mode === 'code' ? 'code' : mode === 'feed' ? 'chat' : 'graph';
  try { localStorage.setItem('asteroide.radarView', mode); } catch { /* ignore */ }
  const ws = $('#radar-workspace');
  if (ws) ws.dataset.view = mode;

  for (const b of document.querySelectorAll('.radar-view-tabs .radar-view-btn')) {
    const active = b.dataset.radarView === mode;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', String(active));
    b.tabIndex = active ? 0 : -1;
  }
  syncMoreViews();

  for (const key of VIEW_KEYS) {
    $(`#radar-view-${key}`)?.classList.toggle('hidden', key !== mode);
  }
  $('#radar-hud-zoom')?.classList.toggle('hidden', !ZOOMABLE_VIEWS.has(mode));
  $('#radar-legend')?.classList.toggle('hidden', !LEGEND_VIEWS.has(mode));
  $('#radar-tooltip')?.classList.add('hidden');
  syncFrameButton();
  syncFiltersLabel(R);
  syncVisualizerVisibility();
  R.status?.renderStrip();
  if (R.snapshot) renderEmptyState(R.snapshot, R);
  renderActiveVisualizer(true);
  onViewChangeCallback?.(mode);
}

function renderActiveVisualizer(autoFit) {
  R.feed?.setFilters({ provider: R.provider, workspace: R.workspace });
  R.liveChat?.setFilters({ provider: R.provider, workspace: R.workspace });
  if (!R.snapshot || R.viewMode === 'code') return;
  if (R.viewMode === 'graph') R.graph?.setData(withPlans(R.snapshot, R.plans), autoFit);
  else if (R.viewMode === 'cortex3d') R.cortex3d?.setData(R.snapshot);
  else if (R.viewMode === 'sankey') R.sankey?.setData(R.snapshot);
  else if (R.viewMode === 'mindmap') R.mindmap?.setData(R.snapshot, autoFit);
  else if (R.viewMode === 'opsfloor') {
    const host = $('#radar-view-opsfloor');
    if (host) renderOpsFloor(host, R.snapshot, { selectedId: S.selectedNode?.id, onSelectNode: handleSelectNode });
  } else if (R.viewMode === 'matrix') R.matrix?.setData(R.snapshot, S.selectedNode?.id);
  else if (R.viewMode === 'treemap') R.treemap?.setData(R.snapshot);
  else if (R.viewMode === 'coupling') R.coupling?.setData(R.snapshot);
  else if (R.viewMode === 'pulse') R.pulse?.setData(R.snapshot);
  else if (R.viewMode === 'telemetry') R.telemetry?.setData(R.snapshot);
}

export async function refreshRadarNow(autoFit = false) {
  R.fitNext = R.fitNext || autoFit;
  if (R.loading) { R.reloadAfter = true; return; }
  R.loading = true;
  try {
    const qs = new URLSearchParams({ window: R.window, liveOnly: R.liveOnly ? '1' : '0' });
    if (R.provider) qs.set('provider', R.provider);
    if (R.workspace.trim()) qs.set('workspace', R.workspace.trim());
    const snap = normalizeSnapshot(await api(`/api/radar/snapshot?${qs.toString()}`));
    const fit = R.fitNext;
    R.fitNext = false;
    R.failed = false;
    R.lastPollAt = Date.now();
    const sig = snapshotSignature(snap);
    const changed = sig !== R.lastSnapSig;
    R.lastSnapSig = sig;
    R.snapshot = snap;
    S.radarSnapshot = snap;
    S.radarSources = snap.sources || [];
    if (!changed && !fit) return;
    // The accessories are given before any view asks for them, so an agent wears the same one in all.
    assignTraits(recentAgents(snap).slice(0, MAX_AGENTS));
    syncMarks(snap.sessions);
    renderKpiStrip(snap, R);
    renderProviderChips(snap, R, () => void refreshRadarNow(true));
    renderCollisionBanner(snap, (node, id) => {
      if (node.kind === 'file' && node.fullPath) openFileInRightDrawer(node.fullPath, { preferDiff: true });
      else handleSelectNode(node);
      activeCanvasView()?.focusNode?.(id);
    });
    renderEmptyState(snap, R);
    syncFiltersLabel(R);
    renderActiveVisualizer(fit);
    R.rightDrawer?.setSnapshot(snap);
    renderFloatingInspector();
    void loadSessionDetail();
    onUpdateCallback?.();
  } catch (err) {
    if (!R.failed) showNotice(`${t('errors.radarDisconnected')} ${err.message}`, true);
    R.failed = true;
  } finally {
    R.loading = false;
    if (R.reloadAfter) { R.reloadAfter = false; void refreshRadarNow(false); }
  }
}

/** A dot while connected; the words come back when the connection is lost. */
function paintLiveBadge() {
  const badge = $('#radar-live-badge');
  if (!badge) return;
  const text = t(R.sseConnected ? 'radar.connected' : 'radar.reconnecting');
  badge.querySelector('.radar-live-text').textContent = text;
  badge.title = text;
  badge.classList.toggle('disconnected', !R.sseConnected);
}

function startRadarStream() {
  if (R.closeSse) R.closeSse();
  R.closeSse = openAuthenticatedSse('/api/radar/stream', {
    onOpen: () => {
      R.sseConnected = true;
      paintLiveBadge();
    },
    onEvent: () => {
      if (document.hidden) return;
      R.eventTimer ??= setTimeout(() => { R.eventTimer = null; void refreshRadarNow(false); }, 500);
    },
    onError: () => {
      R.sseConnected = false;
      paintLiveBadge();
    },
  });
  clearInterval(R.pollTimer);
  // SSE pushes live deltas in real time; poll slower when connected and never while window is hidden.
  R.pollTimer = setInterval(() => {
    if (document.hidden) return;
    const minGap = R.sseConnected ? 10_000 : 3_500;
    if (Date.now() - R.lastPollAt >= minGap) void refreshRadarNow(false);
    void refreshRadarTokens(R);
  }, 3500);
  void refreshRadarTokens(R);
}

export function initRadarMode({ onUpdate, onViewChange, onOpenFile, resolveFile, onRightDrawerOpen } = {}) {
  if (R.initialized) return;
  R.initialized = true;
  onUpdateCallback = onUpdate || null;
  onViewChangeCallback = onViewChange || null;
  onOpenFileCallback = onOpenFile || null;
  resolveFileCallback = resolveFile || null;
  onRightDrawerOpenCallback = onRightDrawerOpen || null;

  const graphCanvas = $('#radar-canvas');
  if (!graphCanvas) return;
  decorateRadarChrome(R);
  // Lazy-instantiate secondary visualizers on first visit to save startup GPU/RAM.
  ensureVisualizer(R.viewMode);

  const rightHost = $('#radar-right-inspector');
  if (rightHost) {
    R.rightDrawer = new RadarRightDrawer(rightHost, {
      onOpenInCode: (fullPath) => { R.rightDrawer?.close(); onOpenFileCallback?.(fullPath); },
      onOpenChat: (sessionId) => { setRadarViewMode('feed'); if (sessionId) R.feed?.openSession(sessionId); },
      onFocusNode: (id) => activeCanvasView()?.focusNode?.(id),
      onShowDrawer: (open) => onRightDrawerOpenCallback?.(open),
      onClose: () => {
        R.graph?.clearSelection();
        R.mindmap?.clearSelection();
        R.cortex3d?.clearSelection();
        S.selectedNode = null;
      },
      resolveFile: (fullPath) => resolveFileCallback?.(fullPath),
    });
    window.addEventListener('asteroide:drawer-inset', (e) => {
      R.rightInset = e.detail?.width || 0;
      applyCanvasInsets();
      if (!e.detail?.open && R.rightDrawer?.isOpen) {
        R.rightDrawer.disposeMedia();
        R.rightDrawer.isOpen = false;
      }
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
      onAll: clearRadarSelection,
      onOpen: (sessionId) => { setRadarViewMode('feed'); if (sessionId) R.feed?.openSession(sessionId); },
      onOpenFile: (fullPath, opts) => openFileInRightDrawer(fullPath, opts),
      onOpenCommand: (node) => R.rightDrawer?.openNode(R.snapshot?.nodes?.find((n) => n.id === node.id) || node),
      onInset: (inset) => {
        R.inset = { ...inset, right: R.rightInset };
        applyCanvasInsets();
      },
      onMode: () => syncLiveChat(),
    });
  }

  if (inspectorPanel) initStatus(inspectorPanel);
  for (const tabBtn of document.querySelectorAll('.radar-ins-tab')) {
    tabBtn.addEventListener('click', () => {
      if (tabBtn.dataset.insTab === 'detail' && R.inspectorTab !== 'chat') {
        S.selectedNode = null;
        R.liveChat?.follow(null);
      }
      openInspectorTab(tabBtn.dataset.insTab || 'chat');
    });
  }
  bindArrowKeys($('.radar-inspector-tabs'), '.radar-ins-tab');
  $('#radar-inspector-back')?.addEventListener('click', clearRadarSelection);

  bindRadarStageControls(R, { setRadarViewMode, refreshRadarNow, activeCanvasView, syncFrameButton });
  window.addEventListener('asteroide:theme-changed', () => { renderActiveVisualizer(false); startSparkline(); });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      void refreshRadarNow(false);
      void refreshRadarTokens(R);
    }
  });

  onLocaleChange(() => {
    R.rightDrawer?.relabel();
    syncMoreViews();
    if (R.closeSse) paintLiveBadge();
    if (R.snapshot) {
      renderKpiStrip(R.snapshot, R);
      renderCollisionBanner(R.snapshot, (node, id) => { handleSelectNode(node); activeCanvasView()?.focusNode?.(id); });
      renderEmptyState(R.snapshot, R);
      renderActiveVisualizer(false);
      renderFloatingInspector();
    }
  });

  syncWindowButtons(R);
  setInspectorTab('chat');
  setRadarViewMode(R.viewMode);
  void initRuntime().then(() => { startRadarStream(); void refreshRadarNow(true); });
}
