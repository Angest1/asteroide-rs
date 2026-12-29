/** Shell controller for Code tab sidebar (Explorer/Git/Search) + Floating Right Observability Drawer Overlay. */
import { S, persistSession } from './state.js';
import { showChanges } from './changes-view.js';
import { renderEditor } from './editor-view.js';
import { renderGitPanel } from './git-panel.js';
import { showMetrics } from './metrics-view.js';
import {
  renderActivityTab,
  renderCombinedObservability,
  renderDetectedAgents,
  showLogs,
} from './observability-drawer.js';
import { getRadarViewMode, setRadarViewMode } from './radar/radar-view.js';
import { focusSearchInput, renderSearchResults, runSearch, syncSearchInputs, updateSearchControls } from './search-view.js';
import { showTerminals } from './terminals-view.js';
import { loadGitTreeStatus, refreshTreeNow, renderSidebarTree, sidebarTreeKey, updateTreeRootCollapseUI } from './tree-view.js';
import { $, icon, safeStorage } from './dom.js';
import { t } from './i18n.js';

const DRAWER_WIDTH_KEY = 'asteroide.rightDrawerWidth';
let drawerResizeBound = false;

function clampDrawerWidth(w) {
  const maxAllowed = Math.max(360, Math.min(780, Math.floor((window.innerWidth || 1280) * 0.62)));
  return Math.max(360, Math.min(maxAllowed, Math.round(w || 460)));
}

function emitDrawerInset() {
  const drawer = $('#drawer');
  const open = Boolean(drawer && !drawer.classList.contains('hidden'));
  const narrow = (window.innerWidth || 1280) <= 900;
  const width = open && !narrow ? (drawer.offsetWidth || clampDrawerWidth(Number(safeStorage('get', DRAWER_WIDTH_KEY)))) + 18 : 0;
  window.dispatchEvent(new CustomEvent('asteroide:drawer-inset', { detail: { open, width } }));
}

function bindDrawerResize() {
  if (drawerResizeBound) return;
  const drawer = $('#drawer');
  const handle = $('#drawer-resize-handle');
  if (!drawer || !handle) return;
  drawerResizeBound = true;
  let curW = clampDrawerWidth(Number(safeStorage('get', DRAWER_WIDTH_KEY)) || 460);
  drawer.style.setProperty('--rrd-width', `${curW}px`);

  let dragging = false;
  let startX = 0;
  let startW = curW;
  handle.addEventListener('pointerdown', (e) => {
    dragging = true;
    startX = e.clientX;
    startW = curW;
    handle.classList.add('is-dragging');
    handle.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  handle.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    curW = clampDrawerWidth(startW + (startX - e.clientX));
    drawer.style.setProperty('--rrd-width', `${curW}px`);
  });
  const end = () => {
    if (!dragging) return;
    dragging = false;
    handle.classList.remove('is-dragging');
    safeStorage('set', DRAWER_WIDTH_KEY, String(curW));
    emitDrawerInset();
  };
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
  handle.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    curW = clampDrawerWidth(curW + (e.key === 'ArrowLeft' ? 28 : -28));
    drawer.style.setProperty('--rrd-width', `${curW}px`);
    safeStorage('set', DRAWER_WIDTH_KEY, String(curW));
    emitDrawerInset();
  });
  window.addEventListener('resize', () => {
    curW = clampDrawerWidth(curW);
    drawer.style.setProperty('--rrd-width', `${curW}px`);
    emitDrawerInset();
  });
}

export function initDrawer(open = false) {
  bindDrawerResize();
  setDrawer(Boolean(open));
}

export function updateActiveContextTitle() {
  // Context is shown natively inside the Radar topbar / floating inspector / editor breadcrumb.
}

export function setCenterView(view) {
  const mapped = view === 'chat' ? 'feed' : view === 'code' ? 'code' : 'graph';
  if (getRadarViewMode() !== mapped) {
    setRadarViewMode(mapped);
    return;
  }
  if (mapped === 'code') {
    applySidebarView();
    renderEditor();
  }
}

export function applySidebarView() {
  const view = S.sidebarView;
  $('#sidebar')?.classList.toggle('tree-mode', view === 'tree');
  $('#sidebar')?.classList.toggle('git-mode', view === 'git');
  $('#sidebar')?.classList.toggle('search-mode', view === 'search');
  $('#sidebar-tree')?.classList.toggle('hidden', view !== 'tree');
  $('#sidebar-git')?.classList.toggle('hidden', view !== 'git');
  $('#sidebar-search')?.classList.toggle('hidden', view !== 'search');
  if (view === 'tree') updateTreeRootCollapseUI();
  if (view === 'search') updateSearchControls();

  for (const btn of document.querySelectorAll('.sidebar-nav-btn[data-sidebar-view]')) {
    const active = btn.dataset.sidebarView === view;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  }
}

export function setSidebarView(view, ensureCodeTab = false) {
  S.sidebarView = ['tree', 'git', 'search'].includes(view) ? view : 'tree';
  if (ensureCodeTab && getRadarViewMode() !== 'code') {
    setRadarViewMode('code');
  }
  applySidebarView();
  persistSession();
  if (S.sidebarView === 'tree') {
    if (S.treeDirCache.has('') && S.treeCacheKey === sidebarTreeKey()) void renderSidebarTree(false);
    else void refreshTreeNow();
  }
  if (S.sidebarView === 'git') {
    S.gitState = null;
    S.gitTreeStatus = null;
    S.gitTreeFetchedAt = 0;
    void renderGitPanel(true);
  }
  if (S.sidebarView === 'search') {
    syncSearchInputs();
    updateSearchControls();
    void loadGitTreeStatus().catch(() => { S.gitTreeStatus = null; });
    renderSearchResults(S.searchState.results);
    if (S.searchState.query.trim() && !S.searchState.running) void runSearch();
    focusSearchInput();
  }
}

export function setTab(tab) {
  const valid = ['inspector', 'metrics', 'agents', 'activity', 'logs', 'changes', 'terminals', 'observability'];
  const next = valid.includes(tab) ? tab : 'metrics';
  S.activeTab = next;
  persistSession();
  for (const node of document.querySelectorAll('.drawer-tab')) {
    const active = node.dataset.tab === next;
    node.classList.toggle('active', active);
    node.setAttribute('aria-selected', String(active));
  }
  for (const node of document.querySelectorAll('.drawer-pane')) {
    node.classList.toggle('hidden', node.dataset.pane !== next);
  }
  if (next === 'metrics') showMetrics(true);
  if (next === 'agents') renderDetectedAgents();
  if (next === 'activity') renderActivityTab();
  if (next === 'logs') void showLogs();
  if (next === 'changes') void showChanges();
  if (next === 'terminals') void showTerminals();
  if (next === 'observability') {
    void Promise.all([showChanges(), showTerminals()]).then(() => renderCombinedObservability());
  }
}

export function setDrawer(open) {
  const drawer = $('#drawer');
  if (!drawer) return;
  const next = Boolean(open);
  drawer.classList.toggle('hidden', !next);
  $('#drawer-scrim')?.classList.toggle('hidden', !next);
  const toggle = $('#toggle-control');
  if (toggle) {
    toggle.classList.toggle('active', next);
    toggle.setAttribute('aria-expanded', String(next));
  }
  if (next) {
    setTab(S.activeTab);
    if (S.activeTab !== 'observability') {
      void Promise.all([showChanges(), showTerminals()]).then(() => renderCombinedObservability());
    }
  }
  requestAnimationFrame(() => emitDrawerInset());
}

export function renderThemeToggle() {
  const theme = window.SWETheme ? window.SWETheme.get() : 'cosmic';
  const iconName = theme === 'cosmic' ? 'sparkles' : theme === 'gray' ? 'moon' : 'sun';
  const label = theme === 'cosmic'
    ? t('header.themeCosmic')
    : theme === 'gray'
      ? t('header.themeGray')
      : t('header.themeLight');
  for (const node of document.querySelectorAll('[data-theme-toggle]')) {
    node.replaceChildren(icon(iconName));
    node.title = label;
    node.setAttribute('aria-label', label);
  }
}

export const closeSidebar = () => {};
export const openSidebar = () => {};
