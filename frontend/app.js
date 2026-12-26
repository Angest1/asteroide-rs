/**
 * AsteroIDE — Local Agent Radar & Inspector (100% Local, Strictly Read-Only).
 * Canvas-first Radar with floating translucent left Live Chat/Inspector + integrated Code tab + overlay Observability Drawer.
 */
import { S, readReloadSession } from './js/state.js';
import { api, post } from './js/api.js';
import { wireAppEvents } from './js/app-events.js';
import { showChanges } from './js/changes-view.js';
import { clearAllLocalData, closeAppMenu, openAppMenu, setWorkspaceChangedHandler } from './js/dialogs.js';
import { openFileEditor, renderEditor } from './js/editor-view.js';
import { initFullscreen } from './js/fullscreen.js';
import { renderGitPanel } from './js/git-panel.js';
import { initGlobalActionBar } from './js/global-action-bar.js';
import { getAvailableLocales, getLocalePref, initI18n, onLocaleChange, setLocale, t } from './js/i18n.js';
import { renderActivityTab, renderCombinedObservability, renderDetectedAgents } from './js/observability-drawer.js';
import { buildPipMenuItems, initPipControls } from './js/pip-controls.js';
import { clearRadarSelection, initRadarMode, refreshRadarNow, setRadarViewMode } from './js/radar/radar-view.js';
import { getRuntime, initRuntime, openLocalesFolder } from './js/runtime-bridge.js';
import { initDrawer, renderThemeToggle, setDrawer, setSidebarView, setTab } from './js/shell.js';
import { buildTelemetryMenuItems, initTelemetryControls } from './js/telemetry-controls.js';
import { showTerminals } from './js/terminals-view.js';
import { initTooltips } from './js/tooltip.js';
import { invalidateWorkspaceViews } from './js/tree-ops.js';
import { createListAnimator, refreshTreeNow } from './js/tree-view.js';
import { confirmDialog } from './js/confirm.js';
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

async function openFileFromRadar(fullPath) {
  const norm = String(fullPath || '').replace(/\\/g, '/');
  const root = String(S.workspacePath || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm) return;
  let rel = norm;
  if (root && norm.toLowerCase().startsWith(`${root.toLowerCase()}/`)) {
    rel = norm.slice(root.length + 1);
  } else if (/^[a-zA-Z]:\//.test(norm) || norm.startsWith('/')) {
    // Switch workspace to matching detected workspace if available
    const match = S.detectedWorkspaces
      .map((w) => w.replace(/\\/g, '/').replace(/\/+$/, ''))
      .find((w) => norm.toLowerCase().startsWith(`${w.toLowerCase()}/`));
    if (match) {
      const res = await post('/api/workspace/select', { workspacePath: match });
      await activateWorkspace(res.workspacePath);
      rel = norm.slice(match.length + 1);
    }
  }
  setRadarViewMode('code');
  await openFileEditor(rel);
}

async function loadInitialState() {
  try {
    const st = await api('/api/state');
    S.workspacePath = st.workspacePath || '';
    S.detectedWorkspaces = Array.isArray(st.detectedWorkspaces) ? st.detectedWorkspaces : [];
    if (Array.isArray(st.sources)) S.radarSources = st.sources;
    updateWorkspaceChrome();
  } catch { /* retry on radar refresh */ }
}

function buildSettingsMenuItems() {
  const isTauri = () => Boolean(getRuntime()?.isTauri);
  const locales = () => getAvailableLocales();
  return [
    {
      id: 'toggle-drawer',
      label: () => t('settings.openControlPanel'),
      icon: 'panel',
      checked: () => !$('#drawer')?.classList.contains('hidden'),
      set: (on) => setDrawer(on),
    },
    ...buildTelemetryMenuItems(),
    ...buildPipMenuItems(),
    { separator: true },
    { heading: () => t('settings.languageHeading') },
    {
      id: 'lang-auto',
      label: () => t('settings.languageAuto'),
      radio: true,
      checked: () => getLocalePref() === 'auto',
      set: () => void setLocale('auto'),
    },
    ...locales().map((loc) => ({
      id: `lang-${loc.code}`,
      label: () => loc.nativeName || loc.name || loc.code,
      radio: true,
      checked: () => getLocalePref() === loc.code,
      set: () => void setLocale(loc.code),
    })),
    {
      id: 'open-locales',
      label: () => t('settings.openLocalesFolder'),
      icon: 'folder',
      hidden: () => !isTauri(),
      run: async () => {
        try {
          const path = await openLocalesFolder();
          if (path) showNotice(t('settings.localesFolderOpened', { path }));
        } catch { showNotice(t('errors.localesOpenFailed'), true); }
      },
    },
    { separator: true },
    {
      id: 'clear-radar',
      label: () => t('settings.clearRadarHistory'),
      icon: 'trash',
      danger: true,
      run: async () => {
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
    },
    {
      id: 'reset-prefs',
      label: () => t('settings.resetPrefs'),
      icon: 'undo',
      run: () => { clearAllLocalData(); window.location.reload(); },
    },
  ];
}

async function boot() {
  const rt = await initRuntime();
  await initI18n(rt.locale);
  renderThemeToggle();
  S.APP_MENU_ITEMS = buildSettingsMenuItems();
  setWorkspaceChangedHandler(activateWorkspace);

  wireAppEvents({ activateWorkspace });
  initTooltips();
  initFullscreen();
  initGlobalActionBar({
    onThemeChange: () => {
      renderThemeToggle();
      window.dispatchEvent(new CustomEvent('asteroide:theme-changed'));
    },
    onOpenMenu: (trigger) => {
      S.APP_MENU_ITEMS = buildSettingsMenuItems();
      if (S.appMenu.classList.contains('hidden')) openAppMenu(trigger);
      else closeAppMenu();
    },
  });
  initPipControls({ onChange: () => { S.APP_MENU_ITEMS = buildSettingsMenuItems(); } });
  initTelemetryControls();

  await loadInitialState();

  initRadarMode({
    onUpdate: () => {
      if (!$('#drawer')?.classList.contains('hidden')) {
        if (S.activeTab === 'agents') renderDetectedAgents();
        if (S.activeTab === 'activity') renderActivityTab();
      }
    },
    onViewChange: (mode) => {
      if (mode === 'code') {
        setSidebarView(S.sidebarView || 'tree');
        renderEditor();
      }
    },
    onOpenFile: (fullPath) => void openFileFromRadar(fullPath),
  });

  const saved = readReloadSession();
  S.sidebarView = ['tree', 'git', 'search'].includes(saved?.sidebarView) ? saved.sidebarView : 'tree';
  S.activeTab = saved?.tab || 'metrics';
  // Right observability drawer ALWAYS starts closed by default so the Radar canvas breathes at 100%.
  initDrawer(false);

  onLocaleChange(() => {
    S.APP_MENU_ITEMS = buildSettingsMenuItems();
    if (!$('#drawer')?.classList.contains('hidden')) setTab(S.activeTab);
  });
}

void boot();
