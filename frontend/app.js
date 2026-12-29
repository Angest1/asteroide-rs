/**
 * AsteroIDE — Local Agent Radar & Inspector (100% Local, Strictly Read-Only).
 * Canvas-first Radar with floating translucent left Live Chat/Inspector + integrated Code tab + overlay Observability Drawer.
 */
import { S, readReloadSession } from './js/state.js';
import { api, post } from './js/api.js';
import { wireAppEvents } from './js/app-events.js';
import { showChanges } from './js/changes-view.js';
import { setWorkspaceChangedHandler } from './js/dialogs.js';
import { openFileEditor, renderEditor } from './js/editor-view.js';
import { initFullscreen } from './js/fullscreen.js';
import { renderGitPanel } from './js/git-panel.js';
import { initGlobalActionBar } from './js/global-action-bar.js';
import { initI18n, onLocaleChange } from './js/i18n.js';
import { renderActivityTab, renderCombinedObservability, renderDetectedAgents } from './js/observability-drawer.js';
import { initPipControls, syncPipTheme } from './js/pip-controls.js';
import { clearRadarSelection, initRadarMode, showRadarSources, refreshRadarNow, setRadarViewMode } from './js/radar/radar-view.js';
import { initRuntime } from './js/runtime-bridge.js';
import { initSettings, openSettings, syncSettings } from './js/settings-dialog.js';
import { initDrawer, renderThemeToggle, setDrawer, setSidebarView, setTab } from './js/shell.js';
import { initTelemetryControls, watchTelemetry } from './js/telemetry-controls.js';
import { showTerminals } from './js/terminals-view.js';
import { initTooltips } from './js/tooltip.js';
import { invalidateWorkspaceViews } from './js/tree-ops.js';
import { createListAnimator, refreshTreeNow, renderActiveProjectsList, setProjectSelectHandler } from './js/tree-view.js';
import { initWindowControls } from './js/window-controls.js';
import { $, safeStorage } from './js/dom.js';
import { workspaceLabel } from './js/format.js';
import { showNotice } from './js/ui.js';

if (new URLSearchParams(window.location.search).get('view') === 'pip') {
  window.location.replace('/pip.html?view=pip');
}

S.treeListAnimator = createListAnimator();
S.gitListAnimator = createListAnimator();
try {
  const stored = JSON.parse(safeStorage('get', 'swe-pinned-tabs') || '[]');
  if (Array.isArray(stored)) S.pinnedTabPaths = new Set(stored);
} catch { S.pinnedTabPaths = new Set(); }

function updateWorkspaceChrome() {
  const nameEl = $('#workspace-name');
  if (nameEl) {
    nameEl.textContent = workspaceLabel(S.workspacePath);
    nameEl.title = S.workspacePath;
  }
}

async function activateWorkspace(nextPath) {
  if (!nextPath) return;
  S.workspacePath = nextPath;
  if (!S.detectedWorkspaces.some((p) => p.toLowerCase() === nextPath.toLowerCase())) {
    S.detectedWorkspaces.push(nextPath);
  }
  invalidateWorkspaceViews();
  updateWorkspaceChrome();
  renderActiveProjectsList();
  if (S.centerView === 'code') {
    if (S.sidebarView === 'tree') await refreshTreeNow();
    if (S.sidebarView === 'git') await renderGitPanel(true);
  }
  if (!$('#drawer')?.classList.contains('hidden')) {
    if (S.activeTab === 'changes') await showChanges();
    if (S.activeTab === 'observability') {
      await Promise.all([showChanges(), showTerminals()]);
      renderCombinedObservability();
    }
  }
}

async function resolveWorkspaceFile(fullPath) {
  const norm = String(fullPath || '').replace(/\\/g, '/');
  const root = String(S.workspacePath || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm) return null;
  if (root && norm.toLowerCase().startsWith(`${root.toLowerCase()}/`)) {
    return { relPath: norm.slice(root.length + 1), workspacePath: S.workspacePath };
  }
  if (/^[a-zA-Z]:\//.test(norm) || norm.startsWith('/')) {
    const match = S.detectedWorkspaces
      .map((w) => w.replace(/\\/g, '/').replace(/\/+$/, ''))
      .find((w) => norm.toLowerCase().startsWith(`${w.toLowerCase()}/`));
    if (!match) return null;
    const res = await post('/api/workspace/select', { workspacePath: match });
    await activateWorkspace(res.workspacePath);
    return { relPath: norm.slice(match.length + 1), workspacePath: res.workspacePath };
  }
  return { relPath: norm.replace(/^\/+/, ''), workspacePath: S.workspacePath };
}

async function openFileFromRadar(fullPath) {
  const resolved = await resolveWorkspaceFile(fullPath);
  if (!resolved?.relPath) return;
  setRadarViewMode('code');
  await openFileEditor(resolved.relPath);
}

async function loadInitialState() {
  try {
    const st = await api('/api/state');
    S.workspacePath = st.workspacePath || '';
    S.detectedWorkspaces = Array.isArray(st.detectedWorkspaces) ? st.detectedWorkspaces : [];
    if (Array.isArray(st.sources)) S.radarSources = st.sources;
    updateWorkspaceChrome();
    renderActiveProjectsList();
  } catch { /* retry on radar refresh */ }
}

async function boot() {
  const rt = await initRuntime();
  await initI18n(rt.locale);
  void initWindowControls();
  renderThemeToggle();
  setWorkspaceChangedHandler(activateWorkspace);
  setProjectSelectHandler(async (nextPath) => {
    try {
      const res = await post('/api/workspace/select', { workspacePath: nextPath });
      await activateWorkspace(res.workspacePath);
    } catch (err) {
      showNotice(err.message, true);
    }
  });

  wireAppEvents({ activateWorkspace });
  initTooltips();
  initFullscreen();
  const themeChanged = () => {
    renderThemeToggle();
    window.dispatchEvent(new CustomEvent('asteroide:theme-changed'));
  };
  initSettings({
    onTheme: (theme) => { syncPipTheme(theme); themeChanged(); },
    onSection: (section) => {
      watchTelemetry(section === 'telemetry');
      if (section === 'sources') showRadarSources();
    },
    onHistoryCleared: async () => {
      clearRadarSelection();
      await refreshRadarNow(true);
    },
  });
  initGlobalActionBar({
    onThemeChange: themeChanged,
    onOpenSettings: () => openSettings(),
  });
  initPipControls({ onChange: syncSettings });
  initTelemetryControls();

  await loadInitialState();

  initRadarMode({
    onUpdate: () => {
      renderActiveProjectsList();
      if (!$('#drawer')?.classList.contains('hidden')) {
        if (S.activeTab === 'agents') renderDetectedAgents();
        if (S.activeTab === 'activity') renderActivityTab();
      }
    },
    onViewChange: (mode) => {
      if (mode === 'code') {
        renderActiveProjectsList();
        setSidebarView(S.sidebarView || 'tree');
        renderEditor();
      }
    },
    onOpenFile: (fullPath) => void openFileFromRadar(fullPath),
    resolveFile: (fullPath) => resolveWorkspaceFile(fullPath),
    onRightDrawerOpen: (open) => {
      if (open) {
        S.activeTab = 'inspector';
        setDrawer(true);
      } else {
        setDrawer(false);
      }
    },
  });

  const saved = readReloadSession();
  S.sidebarView = ['tree', 'git', 'search'].includes(saved?.sidebarView) ? saved.sidebarView : 'tree';
  S.activeTab = saved?.tab || 'metrics';
  // Right observability drawer ALWAYS starts closed by default so the Radar canvas breathes at 100%.
  initDrawer(false);

  onLocaleChange(() => {
    if (!$('#drawer')?.classList.contains('hidden')) setTab(S.activeTab);
    updateWorkspaceChrome();
    S.renderSigs.delete('sidebar-tree');
    setSidebarView(S.sidebarView);
    renderEditor();
  });
}

void boot();
