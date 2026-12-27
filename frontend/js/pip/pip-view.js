/**
 * Native Picture-in-Picture Mini-HUD controller (`ADR-0007`).
 * Renders the live `RadarGraphCanvas` + compact Live Chat Feed from a single lightweight
 * Rust IPC snapshot (`get_pip_snapshot`), subscribing to the shared SSE streams ONLY while visible.
 */
import { RadarGraphCanvas } from '../radar/radar-graph.js';
import { normalizeSnapshot } from '../radar/radar-model.js';
import { initI18n, onLocaleChange, t, tPlural } from '../i18n.js';
import {
  getPipSnapshot,
  getPipStatus,
  initRuntime,
  listenTauriEvent,
  openAuthenticatedSse,
  pipDismiss,
  pipExpand,
  pipSetHovered,
  pipUpdatePrefs,
} from '../runtime-bridge.js';
import { renderFeaturedAgent, renderFeedList, renderTooltip, statusSvg } from './pip-render.js';

const IS_WINDOWS = /windows/i.test(navigator.userAgent || '');
const LAYOUT_KEY = 'asteroide.pip.layout';
const LAYOUTS = [
  { id: 'split', labelKey: 'pip.layoutSplit', feedLines: 2 },
  { id: 'graph', labelKey: 'pip.layoutGraph', feedLines: 0 },
  { id: 'chat', labelKey: 'pip.layoutChat', feedLines: 4 },
];
const STATUS_KEYS = {
  waiting_human: 'pip.waiting_human',
  working: 'pip.working',
  waiting: 'pip.waiting',
  error: 'pip.error',
  idle: 'pip.idle',
};

const savedLayout = (() => {
  try { return localStorage.getItem(LAYOUT_KEY); } catch { return null; }
})();

const state = {
  visible: false,
  layout: LAYOUTS.some((l) => l.id === savedLayout) ? savedLayout : 'split',
  idleOpacityPct: 85,
  idleDimEnabled: true,
  hovered: false,
  graph: null,
  lastSnap: null,
  closeRadarSse: null,
  closeFeedSse: null,
  refreshTimer: null,
  heartbeatTimer: null,
  lastFeedKey: '',
  loading: false,
  queued: false,
};

const $ = (sel) => document.querySelector(sel);
const layoutMeta = () => LAYOUTS.find((l) => l.id === state.layout) || LAYOUTS[0];

function applyLayout(nextLayout, persist = true) {
  state.layout = LAYOUTS.some((l) => l.id === nextLayout) ? nextLayout : 'split';
  if (persist) {
    try { localStorage.setItem(LAYOUT_KEY, state.layout); } catch { /* ignore */ }
  }
  const meta = layoutMeta();
  const shell = $('#pip-shell');
  if (shell) shell.dataset.layout = state.layout;
  const modeBtn = $('#pip-view-mode');
  if (modeBtn) {
    const label = t(meta.labelKey);
    modeBtn.textContent = label;
    modeBtn.title = t('pip.layoutToggleTitle', { label });
  }
  syncGraphVisibility(true);
  if (state.lastSnap) {
    state.lastFeedKey = renderFeedList($('#pip-feed'), state.lastSnap.recentFeed || [], meta.feedLines, '');
  }
}

function syncGraphVisibility(refit = false) {
  if (!state.graph) return;
  const showGraph = state.visible && state.layout !== 'chat';
  state.graph.setVisible(showGraph);
  if (showGraph && refit) requestAnimationFrame(() => state.graph?.fitToView(false));
}

function applyOpacityVisual() {
  const shell = $('#pip-shell');
  const pinBtn = $('#pip-pin-opacity');
  if (shell) {
    shell.style.setProperty('--pip-idle-opacity', String((state.idleOpacityPct || 85) / 100));
    shell.classList.toggle('is-css-dimmed', !IS_WINDOWS && state.idleDimEnabled);
  }
  if (pinBtn) {
    const pinnedSolid = !state.idleDimEnabled;
    pinBtn.setAttribute('aria-pressed', String(pinnedSolid));
    pinBtn.title = pinnedSolid
      ? t('pip.pinOpacityFixed', { pct: state.idleOpacityPct })
      : t('pip.pinOpacityDimmed', { pct: state.idleOpacityPct });
    pinBtn.setAttribute('aria-label', pinBtn.title);
  }
}

function renderSnapshot(snap) {
  const shell = $('#pip-shell');
  if (!shell || !snap) return;
  state.lastSnap = snap;

  const overall = snap.overallStatus || 'idle';
  shell.dataset.status = overall;

  const iconHost = $('#pip-status-icon');
  if (iconHost && iconHost.dataset.kind !== overall) {
    iconHost.dataset.kind = overall;
    iconHost.replaceChildren(statusSvg(overall));
  }

  const activeCount = Number(snap.activeCount || 0);
  const summaryEl = $('#pip-agent-summary');
  if (summaryEl) summaryEl.textContent = tPlural('pip.active', activeCount);

  const statusEl = $('#pip-status-text');
  if (statusEl) {
    const waitExtra = snap.waitingHumanCount > 0 && overall !== 'waiting_human'
      ? ` · ${t('pip.waiting_human')} (${snap.waitingHumanCount})`
      : '';
    const extra = snap.collisionCount > 0 ? ` · ${tPlural('pip.collision', snap.collisionCount)}` : '';
    statusEl.textContent = `${t(STATUS_KEYS[overall] || 'pip.idle')}${waitExtra}${extra}`;
  }

  renderGraph(snap.radarSnapshot || null);
  renderFeaturedAgent($('#pip-featured'), snap.featuredAgent || null);
  state.lastFeedKey = renderFeedList(
    $('#pip-feed'),
    Array.isArray(snap.recentFeed) ? snap.recentFeed : [],
    layoutMeta().feedLines,
    state.lastFeedKey,
  );

  const errEl = $('#pip-error');
  if (errEl) {
    errEl.textContent = '';
    errEl.classList.add('hidden');
  }
}

function renderGraph(radarSnapshot) {
  const emptyEl = $('#pip-graph-empty');
  if (!state.graph) return;
  if (!radarSnapshot || !Array.isArray(radarSnapshot.nodes) || !radarSnapshot.nodes.length) {
    state.graph.setData({ nodes: [], edges: [], sessions: [], recentEvents: [] }, false);
    emptyEl?.classList.remove('hidden');
    return;
  }
  emptyEl?.classList.add('hidden');
  state.graph.setData(normalizeSnapshot(radarSnapshot), false);
}

async function refreshSnapshot() {
  if (state.loading) {
    state.queued = true;
    return;
  }
  state.loading = true;
  try {
    const snap = await getPipSnapshot();
    if (snap) renderSnapshot(snap);
  } catch {
    const errEl = $('#pip-error');
    if (errEl) {
      errEl.textContent = t('errors.radarDisconnected');
      errEl.classList.remove('hidden');
    }
  } finally {
    state.loading = false;
    if (state.queued) {
      state.queued = false;
      scheduleRefresh(120);
    }
  }
}

function scheduleRefresh(delayMs = 180) {
  if (state.refreshTimer) return;
  state.refreshTimer = window.setTimeout(() => {
    state.refreshTimer = null;
    if (state.visible) void refreshSnapshot();
  }, delayMs);
}

function startStreams() {
  if (!state.closeRadarSse) {
    state.closeRadarSse = openAuthenticatedSse('/api/radar/stream', {
      onOpen: () => scheduleRefresh(60),
      onEvent: () => scheduleRefresh(160),
      onError: () => {},
    });
  }
  if (!state.closeFeedSse) {
    state.closeFeedSse = openAuthenticatedSse('/api/feed/stream', {
      onOpen: () => scheduleRefresh(60),
      onEvent: () => scheduleRefresh(160),
      onError: () => {},
    });
  }
  if (!state.heartbeatTimer) {
    state.heartbeatTimer = window.setInterval(() => {
      if (state.visible) void refreshSnapshot();
    }, 10_000);
  }
}

function stopStreams() {
  state.closeRadarSse?.();
  state.closeRadarSse = null;
  state.closeFeedSse?.();
  state.closeFeedSse = null;
  if (state.refreshTimer) { clearTimeout(state.refreshTimer); state.refreshTimer = null; }
  if (state.heartbeatTimer) { clearInterval(state.heartbeatTimer); state.heartbeatTimer = null; }
}

function applyStatusPayload(payload) {
  if (!payload) return;
  const wasVisible = state.visible;
  state.visible = Boolean(payload.visible);
  if (typeof payload.idleOpacityPct === 'number') state.idleOpacityPct = payload.idleOpacityPct;
  if (typeof payload.idleDimEnabled === 'boolean') state.idleDimEnabled = payload.idleDimEnabled;
  applyOpacityVisual();
  syncGraphVisibility(!wasVisible && state.visible);

  if (state.visible && !wasVisible) {
    startStreams();
    void refreshSnapshot();
  } else if (!state.visible && wasVisible) {
    stopStreams();
  }
}

function setHover(next) {
  if (state.hovered === next) return;
  state.hovered = next;
  void pipSetHovered(next);
}

function bindControls() {
  const shell = $('#pip-shell');
  if (shell) {
    shell.addEventListener('pointerenter', () => setHover(true));
    shell.addEventListener('pointerleave', () => { if (!shell.matches(':focus-within')) setHover(false); });
    shell.addEventListener('focusin', () => setHover(true));
    shell.addEventListener('focusout', () => {
      queueMicrotask(() => {
        if (!shell.matches(':hover') && !shell.matches(':focus-within')) setHover(false);
      });
    });
  }

  $('#pip-view-mode')?.addEventListener('click', (event) => {
    event.stopPropagation();
    const idx = LAYOUTS.findIndex((l) => l.id === state.layout);
    applyLayout(LAYOUTS[(idx + 1) % LAYOUTS.length].id, true);
  });

  $('#pip-fit-graph')?.addEventListener('click', (event) => { event.stopPropagation(); state.graph?.fitToView(false); });
  $('#pip-expand')?.addEventListener('click', (event) => { event.stopPropagation(); void pipExpand(); });
  $('#pip-close')?.addEventListener('click', (event) => { event.stopPropagation(); void pipDismiss(); });

  $('#pip-pin-opacity')?.addEventListener('click', async (event) => {
    event.stopPropagation();
    const nextDim = !state.idleDimEnabled;
    state.idleDimEnabled = nextDim;
    applyOpacityVisual();
    try {
      const updated = await pipUpdatePrefs({ idleDimEnabled: nextDim });
      if (updated) applyStatusPayload(updated);
    } catch { /* revert on next status event */ }
  });

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { event.preventDefault(); void pipDismiss(); }
  });

  window.addEventListener('storage', (event) => {
    if (event.key === 'swe-theme' && event.newValue && window.SWETheme) {
      window.SWETheme.set(event.newValue, false);
      state.graph?.resize();
    }
  });
}

async function boot() {
  const canvas = $('#pip-graph-canvas');
  if (canvas) {
    state.graph = new RadarGraphCanvas(canvas, {
      onSelectNode: () => {},
      onHoverNode: (node, sx, sy) => renderTooltip($('#pip-tooltip'), node, sx, sy),
      framePadding: { top: 12, bottom: 10, side: 14 },
    });
  }
  bindControls();
  const rt = await initRuntime();
  await initI18n(rt?.locale);
  onLocaleChange(() => {
    applyLayout(state.layout, false);
    applyOpacityVisual();
    if (state.lastSnap) renderSnapshot(state.lastSnap);
  });
  applyLayout(state.layout, false);

  await listenTauriEvent('pip://state', (payload) => applyStatusPayload(payload));
  await listenTauriEvent('pip://theme', (theme) => {
    if (typeof theme === 'string' && window.SWETheme) {
      window.SWETheme.set(theme, false);
      state.graph?.resize();
    }
  });

  try {
    const status = await getPipStatus();
    if (status) applyStatusPayload(status);
  } catch { /* browser preview fallback */ }

  if (state.visible || !window.__TAURI_INTERNALS__) {
    state.visible = true;
    syncGraphVisibility(true);
    startStreams();
    void refreshSnapshot();
  }
}

void boot();
