/** DOM event bindings for Code tab (Explorer/Git/Search/Editor) + Floating Observability Drawer Overlay. */
import { S } from './state.js';
import { post } from './api.js';
import { showChanges } from './changes-view.js';
import {
  buildAppMenu,
  chooseProject,
  closeAppMenu,
  closeProjectMenu,
  openProjectMenu,
  pickWorkspaceFolder,
} from './dialogs.js';
import {
  closeEditorFindWidget,
  editorFindNext,
  editorFindPrev,
  openEditorFindWidget,
  runEditorFind,
  updateEditorFindControls,
} from './editor-find.js';
import {
  closeEditorTab,
  copyEditorPath,
  editorAbsolutePath,
  editorTab,
  openFileEditor,
  renderEditor,
  syncEditorScroll,
  togglePinEditorTab,
} from './editor-view.js';
import { exportConversation } from './export-chat.js';
import { renderGitGraph } from './git-graph.js';
import { openGitFileDiff, renderGitPanel, showGitFileContextMenu } from './git-panel.js';
import { t } from './i18n.js';
import { showMetrics } from './metrics-view.js';
import { clearLogs, renderCombinedObservability } from './observability-drawer.js';
import { clearRadarSelection, setRadarViewMode } from './radar/radar-view.js';
import {
  clearSearch,
  openSearchMatch,
  renderSearchResults,
  runSearch,
  scheduleSearch,
  showSearchFileContextMenu,
  updateSearchControls,
} from './search-view.js';
import { setDrawer, setSidebarView, setTab } from './shell.js';
import { showTerminals } from './terminals-view.js';
import { closeContextMenu, searchInDirectory, showContextMenu } from './tree-ops.js';
import { collapseTreeFolders, refreshTreeNow, setTreeChangedOnly, setTreeRootCollapsed } from './tree-view.js';
import { $ } from './dom.js';

export function wireAppEvents({ activateWorkspace }) {
  document.body.append(S.appMenu, S.projectMenu);

  $('#brand-home')?.addEventListener('click', () => {
    clearRadarSelection();
    setRadarViewMode('graph');
  });

  // Code tab left sidebar tabs (Explorador | Git | Buscar)
  for (const btn of document.querySelectorAll('.sidebar-nav-btn[data-sidebar-view]')) {
    btn.addEventListener('click', () => setSidebarView(btn.dataset.sidebarView));
  }

  // Read-only Explorer
  $('#sidebar-tree-refresh')?.addEventListener('click', () => void refreshTreeNow());
  $('#sidebar-tree-collapse')?.addEventListener('click', () => collapseTreeFolders());
  $('#sidebar-tree-filter')?.addEventListener('click', () => setTreeChangedOnly(!S.treeShowChangedOnly));
  $('#sidebar-tree-toggle')?.addEventListener('click', () => setTreeRootCollapsed(!S.treeRootCollapsed));
  $('#sidebar-tree-body')?.addEventListener('click', (e) => {
    const btn = e.target instanceof Element ? e.target.closest('[data-action="open-file"], .tree-file-row') : null;
    if (btn?.dataset.path) void openFileEditor(btn.dataset.path);
  });
  $('#sidebar-tree')?.addEventListener('contextmenu', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    const fileRow = target?.closest('.tree-file-row');
    const folder = target?.closest('.tree-folder');
    if (!fileRow && !folder) return;
    e.preventDefault();
    if (fileRow) {
      const p = fileRow.dataset.path || '';
      const dir = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
      showContextMenu(e.clientX, e.clientY, [
        { label: t('inspector.openFile'), icon: 'file', onSelect: () => void openFileEditor(p) },
        dir ? { label: t('inspector.searchInDir'), icon: 'search', onSelect: () => searchInDirectory(dir) } : null,
        null,
        { label: t('inspector.copyName'), icon: 'copy', onSelect: () => void copyEditorPath(p.split('/').pop() || p) },
        { label: t('inspector.copyPath'), icon: 'copy', onSelect: () => void copyEditorPath(editorAbsolutePath(p)) },
        { label: t('inspector.copyRelPath'), icon: 'copy', onSelect: () => void copyEditorPath(p) },
      ]);
    } else if (folder) {
      const dir = folder.dataset.dirPath || '';
      showContextMenu(e.clientX, e.clientY, [
        { label: t('inspector.searchInDir'), icon: 'search', onSelect: () => searchInDirectory(dir) },
        { label: t('inspector.copyPath'), icon: 'copy', onSelect: () => void copyEditorPath(editorAbsolutePath(dir)) },
      ]);
    }
  });

  // Read-only Git
  $('#git-refresh')?.addEventListener('click', () => void renderGitPanel(true));
  $('#git-graph-refresh')?.addEventListener('click', () => void renderGitGraph());
  $('#git-graph-more')?.addEventListener('click', () => { S.gitGraphLimit += 100; void renderGitGraph(); });
  $('#git-status')?.addEventListener('click', (e) => {
    const btn = e.target instanceof Element ? e.target.closest('[data-action="git-open"]') : null;
    if (!btn?.dataset.path) return;
    if (btn.dataset.group === 'untracked') void openFileEditor(btn.dataset.path);
    else void openGitFileDiff(btn.dataset.path, btn.dataset.group === 'staged' ? 'staged' : 'head');
  });
  $('#git-status')?.addEventListener('contextmenu', (e) => {
    const row = e.target instanceof Element ? e.target.closest('.git-row') : null;
    if (row) showGitFileContextMenu(e, row.dataset.path || '', row.dataset.group || 'unstaged');
  });

  // Read-only Workspace Search
  $('#search-query')?.addEventListener('input', (e) => { S.searchState.query = e.target.value; scheduleSearch(); });
  $('#search-include')?.addEventListener('input', (e) => { S.searchState.include = e.target.value; scheduleSearch(); });
  $('#search-exclude')?.addEventListener('input', (e) => { S.searchState.exclude = e.target.value; scheduleSearch(); });
  $('#search-case')?.addEventListener('click', () => { S.searchState.caseSensitive = !S.searchState.caseSensitive; updateSearchControls(); void runSearch(); });
  $('#search-word')?.addEventListener('click', () => { S.searchState.wholeWord = !S.searchState.wholeWord; updateSearchControls(); void runSearch(); });
  $('#search-regex')?.addEventListener('click', () => { S.searchState.regex = !S.searchState.regex; updateSearchControls(); void runSearch(); });
  $('#search-details-toggle')?.addEventListener('click', () => { S.searchState.detailsVisible = !S.searchState.detailsVisible; updateSearchControls(); });
  $('#search-refresh')?.addEventListener('click', () => void runSearch());
  $('#search-clear')?.addEventListener('click', () => clearSearch());
  $('#search-results')?.addEventListener('click', (e) => {
    const el = e.target instanceof Element ? e.target.closest('[data-action]') : null;
    if (!el) return;
    if (el.dataset.action === 'search-toggle-file') {
      const p = el.dataset.path;
      if (S.searchState.expanded.has(p)) S.searchState.expanded.delete(p);
      else S.searchState.expanded.add(p);
      renderSearchResults(S.searchState.results);
    } else if (el.dataset.action === 'search-open') {
      void openSearchMatch(el.dataset.path, el.dataset.line, el.dataset.column, el.dataset.matchLength);
    }
  });
  $('#search-results')?.addEventListener('contextmenu', (e) => {
    const head = e.target instanceof Element ? e.target.closest('.search-file-head') : null;
    if (head?.dataset.path) { e.preventDefault(); showSearchFileContextMenu(e, head.dataset.path); }
  });

  // Active Project selector (switch only)
  $('#open-workspace')?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (S.projectMenu.classList.contains('hidden')) openProjectMenu();
    else closeProjectMenu();
  });
  S.projectMenu.addEventListener('click', (e) => {
    const item = e.target instanceof Element ? e.target.closest('[data-project]') : null;
    if (!item) return;
    if (item.dataset.project === '__choose__') void pickWorkspaceFolder();
    else void chooseProject(item.dataset.project);
  });
  $('#workspace-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const raw = $('#workspace-input')?.value?.trim();
    if (!raw) return;
    try {
      const res = await post('/api/workspace/select', { workspacePath: raw });
      $('#workspace-dialog')?.close();
      await activateWorkspace(res.workspacePath);
    } catch (err) {
      const el = $('#workspace-error');
      if (el) { el.textContent = err.message; el.classList.remove('hidden'); }
    }
  });
  $('#browse-workspace')?.addEventListener('click', () => void pickWorkspaceFolder());
  $('#close-workspace')?.addEventListener('click', () => $('#workspace-dialog')?.close());
  $('#cancel-workspace')?.addEventListener('click', () => $('#workspace-dialog')?.close());

  // Read-only Code & Diff Viewer
  $('#editor-tabs')?.addEventListener('click', (e) => {
    const act = e.target instanceof Element ? e.target.closest('[data-action]') : null;
    if (!act?.dataset.path) return;
    if (act.dataset.action === 'activate-editor-tab') { S.activeEditorPath = act.dataset.path; renderEditor(); }
    else if (act.dataset.action === 'pin-editor-tab') togglePinEditorTab(act.dataset.path);
    else if (act.dataset.action === 'close-editor-tab') closeEditorTab(act.dataset.path);
  });
  $('#editor-scroll')?.addEventListener('scroll', syncEditorScroll, { passive: true });
  $('#editor-find-toggle')?.addEventListener('click', () => openEditorFindWidget());
  $('#editor-pin-toggle')?.addEventListener('click', () => { if (S.activeEditorPath) togglePinEditorTab(S.activeEditorPath); });
  $('#editor-diff-toggle')?.addEventListener('click', () => {
    const tab = editorTab();
    if (!tab) return;
    tab.diff = !tab.diff;
    renderEditor();
  });
  $('#editor-find-query')?.addEventListener('input', (e) => { S.editorFindState.query = e.target.value; runEditorFind({ selectMatch: true }); });
  $('#editor-find-case')?.addEventListener('click', () => { S.editorFindState.caseSensitive = !S.editorFindState.caseSensitive; updateEditorFindControls(); runEditorFind({ selectMatch: true }); });
  $('#editor-find-word')?.addEventListener('click', () => { S.editorFindState.wholeWord = !S.editorFindState.wholeWord; updateEditorFindControls(); runEditorFind({ selectMatch: true }); });
  $('#editor-find-regex')?.addEventListener('click', () => { S.editorFindState.regex = !S.editorFindState.regex; updateEditorFindControls(); runEditorFind({ selectMatch: true }); });
  $('#editor-find-prev')?.addEventListener('click', () => editorFindPrev());
  $('#editor-find-next')?.addEventListener('click', () => editorFindNext());
  $('#editor-find-close')?.addEventListener('click', () => closeEditorFindWidget());

  // Floating Right Observability Drawer Overlay
  $('#toggle-control')?.addEventListener('click', () => setDrawer($('#drawer')?.classList.contains('hidden')));
  $('#close-control')?.addEventListener('click', () => setDrawer(false));
  $('#drawer-scrim')?.addEventListener('click', () => setDrawer(false));
  for (const tabBtn of document.querySelectorAll('.drawer-tab[data-tab]')) {
    tabBtn.addEventListener('click', () => setTab(tabBtn.dataset.tab));
  }
  $('#refresh-metrics')?.addEventListener('click', () => showMetrics(true));
  $('#refresh-changes')?.addEventListener('click', () => void showChanges());
  $('#obs-refresh-changes')?.addEventListener('click', () => void Promise.all([showChanges(), showTerminals()]).then(() => renderCombinedObservability()));
  $('#clear-logs')?.addEventListener('click', () => void clearLogs());
  $('#activity-clear-node')?.addEventListener('click', () => clearRadarSelection());
  $('#export-chat')?.addEventListener('click', () => void exportConversation());

  S.appMenu.addEventListener('click', (e) => {
    const entry = e.target instanceof Element ? e.target.closest('[data-menu]') : null;
    if (!entry) return;
    const item = S.APP_MENU_ITEMS.find((i) => i.id === entry.dataset.menu);
    if (!item) return;
    if (!item.stayOpen) closeAppMenu();
    if (item.run) void item.run();
    else if (item.set) void item.set(!(typeof item.checked === 'function' ? item.checked() : false));
    if (item.stayOpen) buildAppMenu();
  });

  document.addEventListener('click', (e) => {
    const el = e.target instanceof Element ? e.target : null;
    if (S.contextMenuNode && !el?.closest('.context-menu')) closeContextMenu();
    if (!S.appMenu.classList.contains('hidden') && !el?.closest('.app-menu') && !el?.closest('[data-app-menu-trigger]')) closeAppMenu();
    if (!S.projectMenu.classList.contains('hidden') && !el?.closest('.app-menu') && !el?.closest('#open-workspace')) closeProjectMenu();
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeContextMenu();
      closeAppMenu();
      closeProjectMenu();
      if (!$('#drawer')?.classList.contains('hidden')) setDrawer(false);
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && S.centerView === 'code') {
      e.preventDefault();
      openEditorFindWidget();
    }
  });
}
