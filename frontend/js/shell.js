/** App shell chrome (SRP: drawer, tabs and sidebar switching only). */
import { S } from './state.js';
import { showLogs } from './artifacts-view.js';
import { showChanges } from './changes-view.js';
import { scheduleChatRail } from './chat-view.js';
import { renderGitPanel } from './git-panel.js';
import { showMetrics } from './metrics-view.js';
import { safeSignature } from './render.js';
import { renderRolesView } from './roles-view.js';
import { focusSearchInput, renderSearchResults, runSearch, syncSearchInputs, updateSearchControls } from './search-view.js';
import { persistSession } from './state.js';
import { showTerminals } from './terminals-view.js';
import { loadGitTreeStatus, refreshTreeNow, sidebarTreeSignature, updateTreeRootCollapseUI } from './tree-view.js';
import { renderFlowView } from './workflow.js';
import { $, icon } from './dom.js';
import { t } from './i18n.js';

/** Below this width the panel floats over the chat instead of sitting beside it (layout.css). */
const panelFloats = window.matchMedia('(max-width: 1180px)');

/** A floating panel would cover the chat, so it only opens when the user asks. */
export function initDrawer(open) {
  setDrawer(open && !panelFloats.matches);
  panelFloats.addEventListener('change', (e) => { if (e.matches && !isChatInDrawer()) setDrawer(false); });
}

export function isChatInDrawer() {
  return !!document.querySelector('#chat-host > .chat');
}

export function autoSelectDrawerTab(tab) {
  if (panelFloats.matches || isChatInDrawer()) return false;
  setDrawer(true);
  setTab(tab);
  return true;
}

export function applySidebarView() {
  const tree = S.sidebarView === 'tree';
  const git = S.sidebarView === 'git';
  const search = S.sidebarView === 'search';
  $('#sidebar')?.classList.toggle('tree-mode', tree);
  $('#sidebar')?.classList.toggle('git-mode', git);
  $('#sidebar')?.classList.toggle('search-mode', search);
  $('#sidebar-conversations')?.classList.toggle('hidden', S.sidebarView !== 'conversations');
  $('#sidebar-tree')?.classList.toggle('hidden', !tree);
  if (tree) updateTreeRootCollapseUI();
  $('#sidebar-git')?.classList.toggle('hidden', !git);
  $('#sidebar-search')?.classList.toggle('hidden', !search);
  const treeToggle = $('#sidebar-view-toggle');
  if (treeToggle) {
    const label = tree ? t('orchestrator.viewConversations') : t('orchestrator.viewFiles');
    treeToggle.classList.toggle('active', tree);
    treeToggle.setAttribute('aria-pressed', String(tree));
    treeToggle.setAttribute('aria-label', label);
    treeToggle.title = label;
    treeToggle.replaceChildren(icon(tree ? 'messages' : 'tree'));
  }
  const gitToggle = $('#sidebar-git-toggle');
  if (gitToggle) {
    const label = git ? t('orchestrator.viewConversations') : t('orchestrator.viewGit');
    gitToggle.classList.toggle('active', git);
    gitToggle.setAttribute('aria-pressed', String(git));
    gitToggle.setAttribute('aria-label', label);
    gitToggle.title = label;
  }
  const searchToggle = $('#sidebar-search-toggle');
  if (searchToggle) {
    const label = search ? t('orchestrator.viewConversations') : t('orchestrator.viewSearch');
    searchToggle.classList.toggle('active', search);
    searchToggle.setAttribute('aria-pressed', String(search));
    searchToggle.setAttribute('aria-label', label);
    searchToggle.title = label;
  }
  if (search) updateSearchControls();
}

export function setSidebarView(view) {
  S.sidebarView = view === 'tree' || view === 'git' || view === 'search' ? view : 'conversations';
  applySidebarView();
  persistSession();
  if (S.sidebarView === 'tree') {
    // Re-read the filesystem every time the view is opened, so the tree always reflects what is on disk now.
    void refreshTreeNow().then(() => S.renderSigs.set('sidebar-tree', safeSignature(sidebarTreeSignature)));
  }
  if (S.sidebarView === 'git') {
    // Drop the briefly-cached status so switching in always shows the current working tree.
    S.gitState = null;
    S.gitTreeStatus = null;
    S.gitTreeFetchedAt = 0;
    void renderGitPanel(true, true, true);
  }
  if (S.sidebarView === 'search') {
    syncSearchInputs();
    updateSearchControls();
    void loadGitTreeStatus().then(() => {
      if (S.sidebarView === 'search' && S.searchState.results) renderSearchResults(S.searchState.results);
    }).catch(() => { S.gitTreeStatus = null; });
    if (S.searchState.results) renderSearchResults(S.searchState.results);
    else renderSearchResults(null);
    if (S.searchState.query.trim() && !S.searchState.running) void runSearch();
    focusSearchInput();
  }
}

export function setTab(tab) {
  S.activeTab = tab;
  S.followObservability = true;
  persistSession();
  for (const node of document.querySelectorAll('.drawer-tab')) node.classList.toggle('active', node.dataset.tab === tab);
  for (const node of document.querySelectorAll('.drawer-pane')) node.classList.toggle('hidden', node.dataset.pane !== tab);
  if (tab === 'logs') void showLogs();
  if (tab === 'metrics') showMetrics(true);
  if (tab === 'changes') void showChanges(true);
  if (tab === 'terminals') void showTerminals(true);
  if (tab === 'observability') { void showChanges(true); void showTerminals(true); }
  if (tab === 'flow') renderFlowView();
  if (tab === 'roles') renderRolesView();
  scheduleChatRail();
}

/** The single visible drawer pane (the combined observability pane shares the same views). */

export function activeDrawerPane() {
  return document.querySelector('.drawer-pane:not(.hidden)');
}

export function setDrawer(open) {
  const drawer = $('#drawer');
  if (!drawer) return;
  drawer.classList.toggle('hidden', !open);
  $('#shell')?.classList.toggle('drawer-open', open);
  persistSession();
  const toggle = $('#toggle-control');
  if (toggle) { toggle.classList.toggle('active', open); toggle.setAttribute('aria-expanded', String(open)); }
  const handle = $('#drawer-handle');
  if (handle) { handle.classList.toggle('hidden', open); handle.setAttribute('aria-expanded', String(open)); }
  if (open) setTab(S.activeTab);
}

/* ---------- observability: changes & diff engine ---------- */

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

export const closeSidebar = () => { $('#sidebar').classList.remove('open'); $('#scrim').classList.add('hidden'); };

export const openSidebar = () => { $('#sidebar').classList.add('open'); $('#scrim').classList.remove('hidden'); };
