/**
 * Canvas-First Live Agent Radar controller (`D-024`, `D-039`..`D-041`, `ADR-0010`).
 * Full-viewport Radar stage + floating translucent left panel (Live Chat / Actividad / Lista / Fuentes)
 * + integrated read-only Code tab + 9 secondary visualizers.
 */
import { S } from '../state.js';
import { api, post } from '../api.js';
import { confirmDialog } from '../confirm.js';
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
import { normalizeSnapshot } from './radar-model.js';
import { RadarMatrixView } from './radar-matrix.js';
import { RadarMindMapCanvas } from './radar-mindmap.js';
import { renderOpsFloor } from './radar-opsfloor.js';
import { RadarPulseCanvas } from './radar-pulse.js';
import { RadarSankeyCanvas } from './radar-sankey.js';
import { RadarTelemetryConsole } from './radar-telemetry.js';
import { RadarTreemapCanvas } from './radar-treemap.js';
import {
  refreshRadarTokens,
  renderCollisionBanner,
  renderEmptyState,
  renderFooterStats,
  renderKpiStrip,
  renderProviderChips,
  setSparklineActiveCheck,
  startSparkline,
  stopSparkline,
} from './radar-kpi.js';

let savedView = localStorage.getItem('asteroide.radarView') || 'graph';
if (!VIEW_KEYS.includes(savedView)) savedView = 'graph';

let onUpdateCallback = null;
let onViewChangeCallback = null;
let onOpenFileCallback = null;

const R = {
  window: 'live',
  liveOnly: true,
  viewMode: savedView,
  inspectorTab: 'chat',
  provider: '',
  workspace: '',
  snapshot: null,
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
  inset: { left: 0, bottom: 0, reserved: 0 },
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

function ensureVisualizer(mode) {
  const cb = { onSelectNode: handleSelectNode, onHoverNode: renderNodeTooltip };
  if (mode === 'graph' && !R.graph && $('#radar-canvas')) {
    R.graph = new RadarGraphCanvas($('#radar-canvas'), cb);
    R.graph.setInset(R.inset);
  } else if (mode === 'cortex3d' && !R.cortex3d && $('#radar-cortex3d-canvas')) {
    R.cortex3d = new RadarCortex3DCanvas($('#radar-cortex3d-canvas'), cb);
  } else if (mode === 'sankey' && !R.sankey && $('#radar-sankey-canvas')) {
    R.sankey = new RadarSankeyCanvas($('#radar-sankey-canvas'), cb);
  } else if (mode === 'mindmap' && !R.mindmap && $('#radar-mindmap-canvas')) {
    R.mindmap = new RadarMindMapCanvas($('#radar-mindmap-canvas'), cb);
    R.mindmap.setInset?.(R.inset);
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
  const titleEl = $('#radar-inspector-title');
  const backBtn = $('#radar-inspector-back');
  const hasNode = Boolean(S.selectedNode && R.inspectorTab === 'detail');
  backBtn?.classList.toggle('hidden', !hasNode);
  if (titleEl) titleEl.textContent = hasNode ? (S.selectedNode.label || t('radar.inspector.detail')) : t('radar.inspector.detail');
  if (R.inspectorTab === 'chat') return;

  renderInspectorContent(host, {
    tab: R.inspectorTab,
    snapshot: R.snapshot,
    selectedNode: S.selectedNode,
    sessionDetail: S.selectedSessionDetail,
    sessionError: S.selectedSessionError,
    onFocusNode: (id) => focusRadarNodeById(id),
    onOpenChat: (sessionId) => { setRadarViewMode('feed'); if (sessionId) R.feed?.openSession(sessionId); },
    onOpenFile: (fullPath) => onOpenFileCallback?.(fullPath),
    onToggleProvider: async (provider, enabled) => {
      try {
        await post('/api/radar/source', { provider, enabled });
        await refreshRadarNow(false);
      } catch (err) { showNotice(err.message, true); }
    },
    onClearHistory: async () => {
      const ok = await confirmDialog({
        title: t('settings.clearRadarHistory'),
        message: t('settings.clearRadarHistoryMsg'),
        confirmText: t('common.confirm'),
        cancelText: t('common.cancel'),
        variant: 'danger',
      });
      if (!ok) return;
      await post('/api/radar/clear', { confirm: true });
      clearRadarSelection();
      await refreshRadarNow(true);
      showNotice(t('settings.radarHistoryCleared'));
    },
  });
}

function handleSelectNode(node) {
  S.selectedNode = node;
  S.selectedSessionDetail = null;
  S.selectedSessionError = false;
  if (node?.kind === 'session' || node?.kind === 'subagent') {
    S.selectedSessionId = node.id.replace(/^sess:/, '');
  }
  if (node && !(R.inspectorTab === 'chat' && (node.kind === 'session' || node.kind === 'subagent'))) {
    setInspectorTab('detail');
  }
  if (node) R.liveChat?.wake();
  R.liveChat?.follow(node);
  $('#radar-inspector-body')?.scrollTo(0, 0);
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
  if (R.viewMode !== 'feed' && R.viewMode !== 'code') startSparkline();
  else stopSparkline();
}

function syncFrameButton() {
  const on = activeCanvasView()?.frame?.on !== false;
  $('#radar-zoom-fit')?.setAttribute('aria-pressed', String(on));
}

export function setRadarViewMode(mode) {
  if (!VIEW_KEYS.includes(mode)) return;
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
  let extra = '';
  for (const item of document.querySelectorAll('.radar-more-item')) {
    const active = item.dataset.radarView === mode;
    item.setAttribute('aria-checked', String(active));
    if (active) extra = item.querySelector('strong')?.textContent?.trim() || '';
  }
  $('#radar-more-btn')?.classList.toggle('active', Boolean(extra));
  const moreLabel = $('#radar-more-label');
  if (moreLabel) moreLabel.textContent = extra || t('radar.tabs.more');

  for (const key of VIEW_KEYS) {
    $(`#radar-view-${key}`)?.classList.toggle('hidden', key !== mode);
  }
  $('#radar-hud-zoom')?.classList.toggle('hidden', !ZOOMABLE_VIEWS.has(mode));
  $('#radar-legend')?.classList.toggle('hidden', !LEGEND_VIEWS.has(mode));
  $('#radar-tooltip')?.classList.add('hidden');
  syncFrameButton();
  syncVisualizerVisibility();
  if (R.snapshot) renderEmptyState(R.snapshot, R);
  renderActiveVisualizer(true);
  onViewChangeCallback?.(mode);
}

function renderActiveVisualizer(autoFit) {
  R.feed?.setFilters({ provider: R.provider, workspace: R.workspace });
  R.liveChat?.setFilters({ provider: R.provider, workspace: R.workspace });
  if (!R.snapshot || R.viewMode === 'code') return;
  if (R.viewMode === 'graph') R.graph?.setData(R.snapshot, autoFit);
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
    renderKpiStrip(snap, R);
    renderProviderChips(snap, R, () => void refreshRadarNow(true));
    renderCollisionBanner(snap, (node, id) => { handleSelectNode(node); activeCanvasView()?.focusNode?.(id); });
    renderEmptyState(snap, R);
    renderFooterStats(snap);
    renderActiveVisualizer(fit);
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

function startRadarStream() {
  if (R.closeSse) R.closeSse();
  const badge = $('#radar-live-badge');
  R.closeSse = openAuthenticatedSse('/api/radar/stream', {
    onOpen: () => {
      R.sseConnected = true;
      if (badge) { badge.textContent = t('radar.connected'); badge.classList.remove('disconnected'); }
    },
    onEvent: () => {
      if (document.hidden) return;
      R.eventTimer ??= setTimeout(() => { R.eventTimer = null; void refreshRadarNow(false); }, 500);
    },
    onError: () => {
      R.sseConnected = false;
      if (badge) { badge.textContent = t('radar.reconnecting'); badge.classList.add('disconnected'); }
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

export function initRadarMode({ onUpdate, onViewChange, onOpenFile } = {}) {
  if (R.initialized) return;
  R.initialized = true;
  onUpdateCallback = onUpdate || null;
  onViewChangeCallback = onViewChange || null;
  onOpenFileCallback = onOpenFile || null;
  setSparklineActiveCheck(() => R.viewMode !== 'feed' && R.viewMode !== 'code');

  const graphCanvas = $('#radar-canvas');
  if (!graphCanvas) return;
  decorateRadarChrome();
  // Lazy-instantiate secondary visualizers on first visit to save startup GPU/RAM.
  ensureVisualizer(R.viewMode);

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
      onInset: (inset) => {
        R.inset = inset;
        const ws = $('#radar-workspace');
        ws?.style.setProperty('--radar-panel-inset', `${Math.round(inset.left || 0)}px`);
        ws?.style.setProperty('--radar-kpi-inset', `${Math.round(inset.reserved || 0)}px`);
        R.graph?.setInset(inset);
        R.mindmap?.setInset?.(inset);
      },
      onMode: () => syncLiveChat(),
    });
  }

  for (const tabBtn of document.querySelectorAll('.radar-ins-tab')) {
    tabBtn.addEventListener('click', () => {
      if (tabBtn.dataset.insTab === 'detail' && R.inspectorTab !== 'chat') {
        S.selectedNode = null;
        R.liveChat?.follow(null);
      }
      if (R.liveChat && !R.liveChat.on) R.liveChat.setMode('fixed');
      setInspectorTab(tabBtn.dataset.insTab || 'chat');
      R.liveChat?.wake();
      renderFloatingInspector();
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
    if (R.snapshot) {
      renderKpiStrip(R.snapshot, R);
      renderCollisionBanner(R.snapshot, (node, id) => { handleSelectNode(node); activeCanvasView()?.focusNode?.(id); });
      renderEmptyState(R.snapshot, R);
      renderFooterStats(R.snapshot);
      renderActiveVisualizer(false);
      renderFloatingInspector();
    }
  });

  syncWindowButtons(R);
  setInspectorTab('chat');
  setRadarViewMode(R.viewMode);
  void initRuntime().then(() => { startRadarStream(); void refreshRadarNow(true); });
}
