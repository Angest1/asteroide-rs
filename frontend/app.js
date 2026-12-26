import { S } from './js/state.js';
import { api, post } from './js/api.js';
import { openChangesFile, refreshChangesNow, resetTurnObservability } from './js/changes-view.js';
import { attachMessagesFollow, attachObservabilityFollow, forceFollowMessages, markActiveRailInteraction, scheduleChatPin, scheduleChatRail, scrollToInteraction } from './js/chat-view.js';
import { exportConversation } from './js/export-chat.js';
import { initComposerAssist } from './js/composer-assist.js';
import { autoGrow, changeSelectedTaskMode, clearQueuedMessage, loadDraft, onEffortChange, onModelChange, persistTaskConfig, renderComposer, saveDraft, submitMessage, taskActive } from './js/composer.js';
import { buildAppMenu, chooseProject, clearAllLocalData, clearDrafts, closeAppMenu, closeProjectMenu, openAppMenu, openProjectMenu, openRewind, openStageRewind, pickWorkspaceFolder, positionAppMenu, positionProjectMenu } from './js/dialogs.js';
import { closeEditorFindWidget, editorFindNext, editorFindPrev, openEditorFindWidget, runEditorFind, updateEditorFindControls } from './js/editor-find.js';
import { clearEditorSearchTarget, closeAllEditorTabs, closeAllUnpinnedTabs, closeEditorTab, closeEditorTabs, closeEditorTabsUnder, copyEditorPath, editorAbsolutePath, editorTab, exitEditorView, openFileEditor, openInTree, reloadEditorTabs, renderEditor, renderEditorGutter, renderEditorHighlight, reopenLastClosedEditorTab, restoreEditorTabs, saveActiveEditor, syncEditorScroll, togglePinEditorTab, updateEditorStatus } from './js/editor-view.js';
import { renderFlowDiagram } from './js/flow-diagram.js';
import { renderGitGraph, toggleGitGraph } from './js/git-graph.js';
import { gitCommitWithOptions, gitRefreshAfterAction, showGitBranchMenu, showGitCommitMenu, showGitMoreMenu } from './js/git-ops.js';
import { gitGroups, gitTaskId, renderGitPanel, showGitFileContextMenu } from './js/git-panel.js';
import { renderHistory } from './js/history-view.js';
import { showMetrics } from './js/metrics-view.js';
import { renderRolesNow, schedulePoll, updateScrollButton } from './js/render.js';
import { handleRoleFormSubmit, openRoleDialog, resetRolePrompt } from './js/roles-view.js';
import { clearSearch, focusSearchInput, openSearchMatch, renderSearchResults, replaceSearch, runSearch, scheduleSearch, showSearchFileContextMenu, updateSearchControls } from './js/search-view.js';
import { applySidebarView, closeSidebar, initDrawer, openSidebar, renderThemeToggle, setDrawer, setSidebarView, setTab } from './js/shell.js';
import { persistSession, readReloadSession } from './js/state.js';
import { activateWorkspace, connectEvents, newChat, refresh, refreshModels, render, renderHeader, selectTask, setConnection, startRename, tickElapsed, upsertTask } from './js/tasks-view.js';
import { closeContextMenu, revealInFileExplorer, searchInDirectory, showContextMenu, treeCreate, treeDelete, treeDuplicate, treeRename } from './js/tree-ops.js';
import { changedFileMap, collapseTreeFolders, createListAnimator, loadTreeDirectory, refreshTree, refreshTreeNow, setTreeChangedOnly, setTreeRootCollapsed } from './js/tree-view.js';
import { copyText, showNotice } from './js/ui.js';
import { cycleStageGate, getStageGateValue, openStageDialog, renderFlowView } from './js/workflow.js';
import { initAlertTriggers } from './js/alerts.js';
import { confirmDialog } from './js/confirm.js';
import { $, button, element, icon, safeStorage } from './js/dom.js';
import { fullDate, roleName } from './js/format.js';
import { getRuntime, openLocalesFolder, saveToken } from './js/runtime-bridge.js';
import { setupPwa } from './js/pwa.js';
import { initTooltips } from './js/tooltip.js';
import { initRadarMode } from './js/radar/radar-view.js';
import { initFullscreen } from './js/fullscreen.js';
import { initGlobalActionBar } from './js/global-action-bar.js';
import { buildPipMenuItems, initPipControls } from './js/pip-controls.js';
import { buildRemoteMenuItems, initRemoteControls } from './js/remote-controls.js';
import { buildTelemetryMenuItems, initTelemetryControls } from './js/telemetry-controls.js';
import { getAvailableLocales, getLocalePref, initI18n, onLocaleChange, refreshAvailableLocales, setLocale, t, tPlural } from './js/i18n.js';

const viewParam = new URLSearchParams(window.location.search).get('view');
if (viewParam === 'pip') {
  window.location.replace('/pip.html?view=pip');
} else if (viewParam === 'mobile') {
  window.location.replace('/mobile.html?view=mobile');
}

try { S.composerModels = JSON.parse(safeStorage('get', 'swe-models') || '{}') || {}; } catch { S.composerModels = {}; }

try { S.composerEfforts = JSON.parse(safeStorage('get', 'swe-efforts') || '{}') || {}; } catch { S.composerEfforts = {}; }
// Remote (ngrok) access token: taken from ?token= on first load, then stored locally and sent with every API call.

window.addEventListener('keydown', (event) => {
  const hardReload = event.key === 'F5'
    ? (event.ctrlKey || event.metaKey || event.shiftKey)
    : (event.key.toLowerCase() === 'r' && (event.ctrlKey || event.metaKey) && event.shiftKey);
  if (hardReload) safeStorage('set', S.RELOAD_INTENT_KEY, 'hard', 'session');
});

/** Snapshot the parts of the workspace the user is looking at, so a normal reload can restore them. */

initAlertTriggers();

/** Close every expanded diff/terminal when a turn ends, so nothing is left open. */

S.treeListAnimator = createListAnimator();

S.gitListAnimator = createListAnimator();

document.addEventListener('click', (event) => { if (S.contextMenuNode && !(event.target instanceof Element && event.target.closest('.context-menu'))) closeContextMenu(); });

document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeContextMenu(); });

window.addEventListener('blur', closeContextMenu);

$('#sidebar-tree')?.addEventListener('contextmenu', (event) => {
  if (S.sidebarView !== 'tree') return;
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;
  const fileRow = target.closest('.tree-file-row');
  const folder = target.closest('.tree-folder');
  const region = target.closest('#sidebar-tree-body') || target.closest('.sidebar-tree-head') || target.closest('.sidebar-tree-project');
  if (!fileRow && !folder && !region) return;
  event.preventDefault();
  if (fileRow) {
    const path = fileRow.dataset.path || '';
    const isChanged = changedFileMap().has(path);
    const parentDir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    showContextMenu(event.clientX, event.clientY, [
      { label: 'Abrir', icon: 'file', onSelect: () => void openFileEditor(path) },
      isChanged ? { label: 'Ver diff', icon: 'diff', onSelect: () => openChangesFile(path) } : null,
      { label: 'Revelar en el explorador de archivos', icon: 'folder', onSelect: () => void revealInFileExplorer(path) },
      { label: 'Revelar en vista Explorador', icon: 'tree', onSelect: () => void openFileEditor(path).then(() => openInTree(path)) },
      parentDir ? { label: 'Buscar en carpeta contenedora…', icon: 'search', onSelect: () => searchInDirectory(parentDir) } : null,
      null,
      { label: 'Copiar nombre', icon: 'copy', onSelect: () => void copyEditorPath(path.split('/').pop() || path) },
      { label: 'Copiar ruta', icon: 'copy', onSelect: () => void copyEditorPath(editorAbsolutePath(path)) },
      { label: 'Copiar ruta relativa', icon: 'copy', onSelect: () => void copyEditorPath(path) },
      null,
      { label: 'Duplicar archivo…', icon: 'copy', onSelect: () => void treeDuplicate(path) },
      { label: 'Renombrar…', icon: 'edit', onSelect: () => void treeRename(path) },
      { label: 'Eliminar', icon: 'trash', danger: true, onSelect: () => void treeDelete(path) },
    ]);
    return;
  }
  if (folder) {
    const dirPath = folder.dataset.dirPath || '';
    const isOpen = folder.open;
    showContextMenu(event.clientX, event.clientY, [
      { label: 'Nuevo archivo…', icon: 'file-plus', onSelect: () => void treeCreate(dirPath, 'file') },
      { label: 'Nueva carpeta…', icon: 'folder-plus', onSelect: () => void treeCreate(dirPath, 'dir') },
      null,
      { label: 'Revelar en el explorador de archivos', icon: 'folder', onSelect: () => void revealInFileExplorer(dirPath) },
      { label: 'Buscar en esta carpeta…', icon: 'search', onSelect: () => searchInDirectory(dirPath) },
      null,
      { label: isOpen ? 'Colapsar carpeta' : 'Expandir carpeta', icon: 'folder', onSelect: () => {
        if (isOpen) {
          S.treeOpenFolders.delete(dirPath);
          folder.open = false;
        } else {
          S.treeOpenFolders.add(dirPath);
          folder.open = true;
          if (!S.treeDirCache.has(dirPath)) void loadTreeDirectory(dirPath).then(() => refreshTree());
        }
      } },
      null,
      { label: 'Copiar nombre', icon: 'copy', onSelect: () => void copyEditorPath(dirPath.split('/').pop() || dirPath) },
      { label: 'Copiar ruta', icon: 'copy', onSelect: () => void copyEditorPath(editorAbsolutePath(dirPath)) },
      { label: 'Copiar ruta relativa', icon: 'copy', onSelect: () => void copyEditorPath(dirPath) },
      null,
      { label: 'Renombrar…', icon: 'edit', onSelect: () => void treeRename(dirPath) },
      { label: 'Eliminar', icon: 'trash', danger: true, onSelect: () => void treeDelete(dirPath) },
    ]);
    return;
  }
  showContextMenu(event.clientX, event.clientY, [
    { label: 'Nuevo archivo…', icon: 'file-plus', onSelect: () => void treeCreate('', 'file') },
    { label: 'Nueva carpeta…', icon: 'folder-plus', onSelect: () => void treeCreate('', 'dir') },
    null,
    { label: S.treeRootCollapsed ? 'Expandir proyecto' : 'Colapsar proyecto', icon: 'tree', onSelect: () => setTreeRootCollapsed(!S.treeRootCollapsed) },
    { label: 'Revelar en el explorador de archivos', icon: 'folder', onSelect: () => void revealInFileExplorer('') },
  ]);
});

$('#git-status')?.addEventListener('contextmenu', (event) => {
  const target = event.target instanceof Element ? event.target : null;
  const row = target?.closest('.git-row');
  if (!row) return;
  showGitFileContextMenu(event, row.dataset.path || '', row.dataset.group || 'unstaged');
});

/* ---------- editor ---------- */

try {
  const stored = JSON.parse(safeStorage('get', 'swe-pinned-tabs') || '[]');
  if (Array.isArray(stored)) S.pinnedTabPaths = new Set(stored);
} catch { S.pinnedTabPaths = new Set(); }

$('#search-results')?.addEventListener('contextmenu', (event) => {
  const target = event.target instanceof Element ? event.target : null;
  const fileHead = target?.closest('.search-file-head');
  const matchRow = target?.closest('.search-match');
  const fileNode = target?.closest('.search-file');
  const path = fileHead?.dataset.path || matchRow?.dataset.path || fileNode?.querySelector('.search-file-head')?.dataset.path;
  if (!path) return;
  event.preventDefault();
  event.stopPropagation();
  showSearchFileContextMenu(event, path);
});

$('#chat-pin')?.addEventListener('click', () => scrollToInteraction(Number($('#chat-pin')?.dataset.index)));

/* ---------- chat: interaction nav rail (right edge) ---------- */

S.chatRail?.addEventListener('mouseenter', () => { clearTimeout(S.chatRailHideTimer); S.chatRailMenu?.classList.remove('hidden'); });

S.chatRail?.addEventListener('mouseleave', () => {
  clearTimeout(S.chatRailHideTimer);
  S.chatRailHideTimer = setTimeout(() => S.chatRailMenu?.classList.add('hidden'), 160);
});

S.chatRail?.addEventListener('click', (event) => {
  const target = event.target instanceof Element ? event.target.closest('[data-index]') : null;
  if (!target) return;
  const index = Number(target.dataset.index);
  markActiveRailInteraction(index); // highlight the chosen interaction right away, before the smooth scroll settles
  scrollToInteraction(index);
  S.chatRailMenu?.classList.add('hidden');
});

renderThemeToggle();

$('#composer').addEventListener('submit', (event) => { event.preventDefault(); void submitMessage(); });

$('#message').addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && taskActive(S.selectedTask) && !$('#stop').disabled) { event.preventDefault(); $('#stop').click(); return; }
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); $('#composer').requestSubmit(); return; }
  if (event.key === 'ArrowUp' && !$('#message').value && S.selectedTask) {
    const last = S.selectedTask.messages.findLast((message) => message.role === 'user');
    if (last) { event.preventDefault(); $('#message').value = last.content; autoGrow(); }
  }
});

$('#message').addEventListener('input', () => { autoGrow(); saveDraft(); });

$('#export-chat')?.addEventListener('click', () => exportConversation());

initComposerAssist();

$('#stop').addEventListener('click', async () => {
  if (!S.selectedTask) return;
  clearQueuedMessage();
  $('#stop').disabled = true;
  try { await post(`/api/tasks/${encodeURIComponent(S.selectedTask.id)}/interrupt`); await refresh(); }
  catch (error) { showNotice(error.message, true); }
  finally { $('#stop').disabled = false; }
});

$('#artifact-dialog').addEventListener('close', () => { S.activeArtifact = null; });

$('#close-artifact').addEventListener('click', () => $('#artifact-dialog').close());

$('#copy-artifact-content')?.addEventListener('click', () => {
  if (!S.activeArtifact) return;
  void copyText(S.activeArtifact.content, $('#copy-artifact-content'));
});

$('#copy-artifact-path')?.addEventListener('click', () => {
  if (!S.activeArtifact) return;
  void copyText(S.activeArtifact.path, $('#copy-artifact-path'));
});

function buildLanguageMenuItems() {
  const locales = getAvailableLocales();
  const isTauri = () => Boolean(getRuntime()?.isTauri);
  const items = [
    { separator: true },
    { heading: () => t('settings.languageHeading') },
    {
      id: 'lang-auto',
      label: () => t('settings.languageAuto'),
      title: () => t('settings.languageAutoTitle'),
      radio: true,
      checked: () => getLocalePref() === 'auto',
      set: async () => {
        await setLocale('auto');
        try { await post('/api/telemetry/config', { locale: 'auto' }); } catch { /* ignore */ }
      },
    },
  ];
  for (const loc of locales) {
    items.push({
      id: `lang-${loc.code}`,
      label: loc.nativeName || loc.name || loc.code,
      hint: loc.builtin ? loc.code.toUpperCase() : `${loc.code.toUpperCase()} · ext`,
      radio: true,
      checked: () => getLocalePref() === loc.code,
      set: async () => {
        await setLocale(loc.code);
        try { await post('/api/telemetry/config', { locale: loc.code }); } catch { /* ignore */ }
      },
    });
  }
  items.push({
    id: 'lang-open-folder',
    label: () => t('settings.openLocalesFolder'),
    title: () => t('settings.openLocalesFolderTitle'),
    icon: 'folder',
    hidden: () => !isTauri(),
    run: async () => {
      try {
        const dir = await openLocalesFolder();
        if (dir) showNotice(t('settings.localesFolderOpened', { path: dir }));
      } catch {
        showNotice(t('errors.localesOpenFailed'), true);
      }
    },
  });
  return items;
}

function rebuildAppMenuItems() {
  S.APP_MENU_ITEMS = [
    { id: 'open-panel', label: () => t('settings.openControlPanel'), icon: 'panel', hidden: () => document.body.classList.contains('radar-open'), run: () => setDrawer(true) },
    { id: 'refresh-config', label: () => t('settings.reloadConfig'), icon: 'refresh', run: async () => { await refresh(); showNotice(t('settings.reloadedNotice')); } },
    ...buildLanguageMenuItems(),
    { separator: true },
    // Opt-in behaviours of the pipeline. Each one is off unless switched on here, and applies to the next stage that runs.
    { heading: () => t('settings.pipelineHeading') },
    {
      id: 'opt-share-session', label: () => t('settings.shareSession'),
      title: () => t('settings.shareSessionTitle'),
      checked: () => S.state?.config?.planHandoff?.shareSession === true,
      set: (on) => post('/api/config/plan-handoff', { ...(S.state?.config?.planHandoff ?? {}), shareSession: on }),
    },
    {
      id: 'opt-review-changed', label: () => t('settings.reviewChanged'),
      title: () => t('settings.reviewChangedTitle'),
      checked: () => S.state?.config?.planHandoff?.reviewChangedOnly === true,
      set: (on) => post('/api/config/plan-handoff', { shareSession: S.state?.config?.planHandoff?.shareSession === true, reviewChangedOnly: on }),
    },
    {
      id: 'opt-reviewer-session', label: () => t('settings.reviewerSession'),
      title: () => t('settings.reviewerSessionTitle'),
      checked: () => S.state?.config?.correctionLoop?.reviewerKeepsSession === true,
      set: (on) => post('/api/config/correction-loop', { reviewerKeepsSession: on }),
    },
    ...buildPipMenuItems(),
    ...buildRemoteMenuItems(),
    ...buildTelemetryMenuItems(),
    { separator: true },
    {
      id: 'reset-prefs', label: () => t('settings.resetPrefs'), icon: 'undo',
      run: async () => {
        const ok = await confirmDialog({
          eyebrow: t('common.settings').toUpperCase(), title: t('settings.resetPrefs'), variant: 'warning', iconName: 'undo', confirmText: t('settings.resetAction'),
          message: t('settings.resetPrefsConfirm'),
          detail: t('settings.resetPrefsDetail'),
        });
        if (!ok) return;
        for (const key of ['swe-mode', 'swe-agent', 'swe-models', 'swe-efforts', 'swe-show-hidden']) safeStorage('remove', key);
        window.location.reload();
      },
    },
    { id: 'clear-drafts', label: () => t('settings.clearDrafts'), icon: 'trash', run: () => { const removed = clearDrafts(); showNotice(removed ? tPlural('settings.draftsRemoved', removed) : t('settings.noDrafts')); } },
    { id: 'reset-theme', label: () => t('settings.resetTheme'), icon: 'moon', run: () => { safeStorage('remove', 'swe-theme'); window.SWETheme?.set(window.matchMedia?.('(prefers-color-scheme: light)')?.matches ? 'light' : 'cosmic', false); renderThemeToggle(); showNotice(t('settings.themeResetNotice')); } },
    { separator: true },
    {
      id: 'logout', label: () => t('settings.logout'), icon: 'external-link',
      run: async () => {
        const ok = await confirmDialog({
          eyebrow: t('common.settings').toUpperCase(), title: t('settings.logout'), variant: 'warning', iconName: 'external-link', confirmText: t('settings.logout'),
          message: t('settings.logoutConfirm'),
        });
        if (!ok) return;
        saveToken('');
        window.location.reload();
      },
    },
    {
      id: 'wipe', label: () => t('settings.wipeData'), icon: 'erase-database', danger: true,
      run: async () => {
        const ok = await confirmDialog({
          eyebrow: t('common.settings').toUpperCase(), title: t('settings.wipeData'), variant: 'danger', iconName: 'trash', confirmText: t('settings.wipeAction'),
          message: t('settings.wipeConfirm'),
          detail: t('settings.wipeDetail'),
        });
        if (!ok) return;
        clearAllLocalData();
        window.location.reload();
      },
    },
    { id: 'reload', label: () => t('settings.reloadApp'), icon: 'refresh', run: () => window.location.reload() },
  ];
}

rebuildAppMenuItems();

S.appMenu.setAttribute('role', 'menu');

S.appMenu.tabIndex = -1;

document.body.append(S.appMenu);

buildAppMenu();

S.appMenu.addEventListener('click', (event) => {
  const entry = event.target.closest('.app-menu-item');
  if (!entry) return;
  const item = S.APP_MENU_ITEMS.find((candidate) => candidate.id === entry.dataset.menu);
  if (!item) return;
  // A switch or radio stays in the open menu and shows the value kept by the runtime/server.
  if (item.checked) {
    void (async () => {
      try {
        await item.set(!item.checked());
        if (!item.id.startsWith('pip-') && !item.id.startsWith('lang-')) await refresh();
      }
      catch (error) { showNotice(error.message, true); }
      rebuildAppMenuItems();
      buildAppMenu();
    })();
    return;
  }
  closeAppMenu();
  void item.run();
});

document.addEventListener('pointerdown', (event) => {
  if (S.appMenu.classList.contains('hidden')) return;
  if (event.target.closest('#app-menu-btn') || S.appMenu.contains(event.target)) return;
  closeAppMenu();
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || S.appMenu.classList.contains('hidden')) return;
  closeAppMenu();
  $('#app-menu-btn')?.focus();
});

window.addEventListener('resize', () => { if (!S.appMenu.classList.contains('hidden')) positionAppMenu(); });

window.addEventListener('scroll', () => { if (!S.appMenu.classList.contains('hidden')) positionAppMenu(); }, true);

/* ---------- project dropdown (same design as the app menu) ---------- */

S.projectMenu.setAttribute('role', 'menu');

S.projectMenu.tabIndex = -1;

document.body.append(S.projectMenu);

S.projectMenu.addEventListener('click', (event) => {
  const entry = event.target.closest('.app-menu-item');
  if (!entry) return;
  const path = entry.dataset.project;
  if (path === '__choose__') { void pickWorkspaceFolder(); return; }
  void chooseProject(path);
});

document.addEventListener('pointerdown', (event) => {
  if (S.projectMenu.classList.contains('hidden')) return;
  if (event.target.closest('#open-workspace') || S.projectMenu.contains(event.target)) return;
  closeProjectMenu();
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || S.projectMenu.classList.contains('hidden')) return;
  closeProjectMenu();
  $('#open-workspace')?.focus();
});

window.addEventListener('resize', () => { if (!S.projectMenu.classList.contains('hidden')) positionProjectMenu(); });

window.addEventListener('scroll', () => { if (!S.projectMenu.classList.contains('hidden')) positionProjectMenu(); }, true);

$('#toggle-control')?.addEventListener('click', () => setDrawer($('#drawer').classList.contains('hidden')));

$('#drawer-handle')?.addEventListener('click', () => setDrawer(true));

$('#close-control').addEventListener('click', () => {
  S.userManuallyChangedTab = true;
  S.observabilityAutoFollow = false;
  setDrawer(false);
});

for (const id of ['#refresh-changes', '#obs-refresh-changes']) {
  const button = $(id);
  button?.addEventListener('click', () => void refreshChangesNow(button));
}

for (const tab of document.querySelectorAll('.drawer-tab')) {
  tab.addEventListener('click', () => {
    S.userManuallyChangedTab = true;
    S.observabilityAutoFollow = tab.dataset.tab === 'changes';
    setTab(tab.dataset.tab);
  });
}

$('#toggle-hidden').addEventListener('click', () => { S.showHidden = !S.showHidden; safeStorage('set', 'swe-show-hidden', S.showHidden ? '1' : '0'); render(); });

$('#close-rewind').addEventListener('click', () => $('#rewind-dialog').close());

$('#cancel-rewind').addEventListener('click', () => $('#rewind-dialog').close());

$('#apply-rewind').addEventListener('click', async () => {
  if ((!S.rewindTarget && !S.rewindStageTarget) || !S.selectedTask) return;
  const applyButton = $('#apply-rewind'); applyButton.disabled = true;
  try {
    if (S.rewindStageTarget) {
      const stageId = S.rewindStageTarget;
      S.selectedTask = await post(`/api/tasks/${encodeURIComponent(S.selectedTask.id)}/rewind-stage`, { stageId });
      S.rewindStageTarget = null;
      showNotice(`Rebobinado a la etapa «${stageId}»: se reinician esa etapa y las siguientes; las anteriores se conservan.`);
    } else {
      S.selectedTask = await post(`/api/tasks/${encodeURIComponent(S.selectedTask.id)}/rewind`, { checkpointId: S.rewindTarget });
      showNotice('Proyecto rebobinado. Puedes deshacerlo desde el aviso sobre el cuadro de mensaje.');
    }
    upsertTask(S.selectedTask); $('#rewind-dialog').close(); render();
  } catch (error) { $('#rewind-error').textContent = error.message; $('#rewind-error').classList.remove('hidden'); }
  finally { applyButton.disabled = false; }
});

$('#close-stage-dialog').addEventListener('click', () => $('#stage-dialog').close());

$('#cancel-stage-dialog').addEventListener('click', () => $('#stage-dialog').close());

$('#submit-stage-dialog').addEventListener('click', async () => {
  if (!S.stageDialog || !S.selectedTask) return;
  const button = $('#submit-stage-dialog'); button.disabled = true;
  try {
    resetTurnObservability();
    const body = S.stageDialog.mode === 'edit' ? { stageId: S.stageDialog.stageId, content: $('#stage-dialog-text').value } : { stageId: S.stageDialog.stageId, feedback: $('#stage-dialog-text').value };
    S.selectedTask = await post(`/api/tasks/${encodeURIComponent(S.selectedTask.id)}/${S.stageDialog.mode === 'edit' ? 'stage-edit' : 'stage-feedback'}`, body);
    upsertTask(S.selectedTask); $('#stage-dialog').close(); render();
    showNotice(S.stageDialog.mode === 'edit' ? 'Edición guardada. Aprueba para continuar.' : 'Cambios enviados al agente.');
  } catch (error) { $('#stage-dialog-error').textContent = error.message; $('#stage-dialog-error').classList.remove('hidden'); }
  finally { button.disabled = false; }
});

$('#refresh-metrics').addEventListener('click', () => showMetrics(true));

$('#clear-logs').addEventListener('click', () => { S.logBuffer.length = 0; $('#log-view').replaceChildren(); });

$('#flow-view-diagram-btn')?.addEventListener('click', () => {
  S.flowViewMode = 'diagram';
  renderFlowView();
});

$('#flow-view-list-btn')?.addEventListener('click', () => {
  S.flowViewMode = 'list';
  renderFlowView();
});

window.addEventListener('resize', () => {
  if (S.flowViewMode === 'diagram' && S.activeTab === 'flow' && !$('#drawer').classList.contains('hidden')) {
    renderFlowDiagram();
  }
  scheduleChatRail();
});

$('#close-role-dialog')?.addEventListener('click', () => $('#role-dialog')?.close());

$('#cancel-role-dialog')?.addEventListener('click', () => $('#role-dialog')?.close());

$('#role-form')?.addEventListener('submit', handleRoleFormSubmit);
$('#reset-role-prompt')?.addEventListener('click', resetRolePrompt);

$('#roles-list')?.addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  const action = btn.dataset.action;
  const role = btn.dataset.role;
  if (action === 'edit-role') openRoleDialog(role);
});

$('#scrim').addEventListener('click', closeSidebar);

$('#open-sidebar').addEventListener('click', openSidebar);

document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && $('#sidebar').classList.contains('open')) closeSidebar(); });

$('#search').addEventListener('input', (event) => { S.searchTerm = event.target.value; renderHistory(); });

$('#messages').addEventListener('scroll', updateScrollButton, { passive: true });

$('#messages').addEventListener('scroll', scheduleChatPin, { passive: true });
// Act on press, not release: the button is repositioned/hidden as renders stream in, so a
// release-based `click` can be lost when the element moves out from under the pointer.

$('#scroll-bottom').addEventListener('pointerdown', (event) => {
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  forceFollowMessages();
});

$('#scroll-bottom').addEventListener('click', (event) => {
  event.preventDefault();
  // Pointer presses are handled on pointerdown; a keyboard activation reports detail 0.
  if (event.detail === 0) forceFollowMessages();
});

attachMessagesFollow();

attachObservabilityFollow();

for (const option of document.querySelectorAll('.mode-option')) {
  option.addEventListener('click', () => {
    const mode = option.dataset.mode;
    if (S.selectedTask) { void changeSelectedTaskMode(mode); return; }
    S.composerMode = mode; safeStorage('set', 'swe-mode', S.composerMode);
    renderComposer(); renderHeader();
  });
}

$('#agent-select').addEventListener('change', (event) => {
  const newAgent = event.target.value;
  S.composerAgent = newAgent;
  safeStorage('set', 'swe-agent', S.composerAgent);
  if (S.selectedTask && (S.selectedTask.mode ?? 'pipeline') !== 'pipeline') {
    S.selectedTask.agent = newAgent;
    const modelForNewAgent = S.composerModels[newAgent] || '';
    S.selectedTask.model = modelForNewAgent || undefined;
    S.selectedTask.effort = S.composerEfforts[newAgent] || undefined;
    renderComposer(); renderHeader();
    void persistTaskConfig();
    return;
  }
  renderComposer(); renderHeader();
});

$('#open-workspace').addEventListener('click', (event) => {
  event.stopPropagation();
  if (S.projectMenu.classList.contains('hidden')) openProjectMenu(); else closeProjectMenu();
});

$('#close-workspace').addEventListener('click', () => $('#workspace-dialog').close());

$('#cancel-workspace').addEventListener('click', () => $('#workspace-dialog').close());

// Clicking the backdrop (outside the dialog box) closes any modal; clicks inside it are ignored.

for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    const outside = event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
    if (outside) dialog.close();
  });
}

$('#new-chat').addEventListener('click', newChat);

$('#sidebar-view-toggle')?.addEventListener('click', () => { S.userManuallyChangedSidebarView = true; setSidebarView(S.sidebarView === 'tree' ? 'conversations' : 'tree'); });

$('#sidebar-git-toggle')?.addEventListener('click', () => { S.userManuallyChangedSidebarView = true; setSidebarView(S.sidebarView === 'git' ? 'conversations' : 'git'); });

$('#sidebar-tree-toggle')?.addEventListener('click', () => setTreeRootCollapsed(!S.treeRootCollapsed));

$('#sidebar-tree-filter')?.addEventListener('click', () => setTreeChangedOnly(!S.treeShowChangedOnly));

$('#sidebar-tree-new-file')?.addEventListener('click', () => void treeCreate('', 'file'));

$('#sidebar-tree-new-folder')?.addEventListener('click', () => void treeCreate('', 'dir'));

$('#sidebar-tree-refresh')?.addEventListener('click', () => void refreshTreeNow());

$('#sidebar-tree-collapse')?.addEventListener('click', collapseTreeFolders);

$('#sidebar-tree')?.addEventListener('keydown', (event) => {
  if (S.sidebarView !== 'tree') return;
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;
  const fileRow = target.closest('.tree-file-row');
  const folder = target.closest('.tree-folder');
  const path = fileRow?.dataset.path || folder?.dataset.dirPath || '';
  if (!path || (event.key !== 'F2' && event.key !== 'Delete')) return;
  event.preventDefault();
  if (event.key === 'F2') void treeRename(path);
  else void treeDelete(path);
});

/* ---------- search wiring ---------- */

$('#sidebar-search-toggle')?.addEventListener('click', () => { S.userManuallyChangedSidebarView = true; setSidebarView(S.sidebarView === 'search' ? 'conversations' : 'search'); });

$('#search-query')?.addEventListener('input', (event) => { S.searchState.query = event.target.value; updateSearchControls(); scheduleSearch(); });

$('#search-query')?.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') { event.preventDefault(); if (S.searchDebounce) { clearTimeout(S.searchDebounce); S.searchDebounce = null; } void runSearch(); }
  else if (event.key === 'Escape') { event.preventDefault(); clearSearch(); }
});

$('#search-replacement')?.addEventListener('input', (event) => { S.searchState.replacement = event.target.value; });

$('#search-replacement')?.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') { event.preventDefault(); void replaceSearch(null); }
});

$('#search-include')?.addEventListener('input', (event) => { S.searchState.include = event.target.value; scheduleSearch(320); });

$('#search-exclude')?.addEventListener('input', (event) => { S.searchState.exclude = event.target.value; scheduleSearch(320); });

$('#search-case')?.addEventListener('click', () => { S.searchState.caseSensitive = !S.searchState.caseSensitive; updateSearchControls(); void runSearch(); });

$('#search-word')?.addEventListener('click', () => { S.searchState.wholeWord = !S.searchState.wholeWord; updateSearchControls(); void runSearch(); });

$('#search-regex')?.addEventListener('click', () => { S.searchState.regex = !S.searchState.regex; updateSearchControls(); void runSearch(); });

$('#search-preserve-case')?.addEventListener('click', () => { S.searchState.preserveCase = !S.searchState.preserveCase; updateSearchControls(); });

$('#search-changed')?.addEventListener('click', () => { S.searchState.changedOnly = !S.searchState.changedOnly; updateSearchControls(); void runSearch(); });

$('#search-replace-toggle')?.addEventListener('click', () => { S.searchState.replaceVisible = !S.searchState.replaceVisible; updateSearchControls(); if (S.searchState.results) renderSearchResults(S.searchState.results); if (S.searchState.replaceVisible) $('#search-replacement')?.focus(); });

$('#search-details-toggle')?.addEventListener('click', () => { S.searchState.detailsVisible = !S.searchState.detailsVisible; updateSearchControls(); if (S.searchState.detailsVisible) $('#search-include')?.focus(); });

$('#search-refresh')?.addEventListener('click', () => void runSearch());

$('#search-clear')?.addEventListener('click', () => { clearSearch(); focusSearchInput(); });

$('#search-replace-all')?.addEventListener('click', () => void replaceSearch(null));

/* ---------- editor wiring ---------- */

$('#editor-close')?.addEventListener('click', () => { exitEditorView(); });

$('#editor-save')?.addEventListener('click', () => void saveActiveEditor());

$('#editor-diff-toggle')?.addEventListener('click', () => {
  const tab = editorTab();
  if (!tab) return;
  tab.diff = !tab.diff;
  renderEditor();
});

$('#editor-input')?.addEventListener('input', () => {
  const tab = editorTab();
  if (!tab) return;
  clearEditorSearchTarget();
  tab.content = $('#editor-input').value;
  tab.dirty = tab.content !== tab.original;
  updateEditorStatus();
  const item = document.querySelector(`.editor-tab[data-path="${CSS.escape(tab.path)}"]`);
  if (item) item.classList.toggle('dirty', tab.dirty);
  clearTimeout(S.editorHighlightTimer);
  const repaint = () => { renderEditorHighlight(); renderEditorGutter(); syncEditorScroll(); };
  // Keep the highlight in lockstep with fast edits; only large files fall back to a debounce.
  if (tab.content.length < 80_000) repaint();
  else S.editorHighlightTimer = setTimeout(repaint, 60);
  if (S.editorFindState.open) runEditorFind({ keepIndex: true });
});

$('#editor-scroll')?.addEventListener('scroll', () => {
  syncEditorScroll();
  const input = $('#editor-input');
  if (input && (input.scrollTop || input.scrollLeft)) {
    input.scrollTop = 0;
    input.scrollLeft = 0;
  }
}, { passive: true });

$('#editor-input')?.addEventListener('scroll', () => {
  const input = $('#editor-input');
  const scroll = $('#editor-scroll');
  if (!input || !scroll) return;
  const dx = input.scrollLeft;
  const dy = input.scrollTop;
  if (!dx && !dy) return;
  scroll.scrollLeft += dx;
  scroll.scrollTop += dy;
  input.scrollLeft = 0;
  input.scrollTop = 0;
  syncEditorScroll();
});

$('#editor-input')?.addEventListener('select', () => {
  const input = $('#editor-input');
  if (input && (input.scrollTop || input.scrollLeft)) {
    input.scrollTop = 0;
    input.scrollLeft = 0;
  }
});

$('#editor-input')?.addEventListener('keydown', (event) => {
  if (event.key !== 'Tab') return;
  event.preventDefault();
  const input = event.target;
  input.setRangeText('  ', input.selectionStart, input.selectionEnd, 'end');
  input.dispatchEvent(new Event('input', { bubbles: true }));
});

/* ---------- find widget wiring ---------- */

$('#editor-find-query')?.addEventListener('input', () => {
  S.editorFindState.query = $('#editor-find-query').value;
  runEditorFind({ selectMatch: true });
});

$('#editor-find-query')?.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    if (event.shiftKey) editorFindPrev();
    else editorFindNext();
    return;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    closeEditorFindWidget();
    return;
  }
  if (event.altKey && event.key.toLowerCase() === 'c') {
    event.preventDefault();
    S.editorFindState.caseSensitive = !S.editorFindState.caseSensitive;
    updateEditorFindControls();
    runEditorFind({ selectMatch: true });
    return;
  }
  if (event.altKey && event.key.toLowerCase() === 'w') {
    event.preventDefault();
    S.editorFindState.wholeWord = !S.editorFindState.wholeWord;
    updateEditorFindControls();
    runEditorFind({ selectMatch: true });
    return;
  }
  if (event.altKey && event.key.toLowerCase() === 'r') {
    event.preventDefault();
    S.editorFindState.regex = !S.editorFindState.regex;
    updateEditorFindControls();
    runEditorFind({ selectMatch: true });
    return;
  }
});

$('#editor-find-case')?.addEventListener('click', () => {
  S.editorFindState.caseSensitive = !S.editorFindState.caseSensitive;
  updateEditorFindControls();
  runEditorFind({ selectMatch: true });
  $('#editor-find-query')?.focus();
});

$('#editor-find-word')?.addEventListener('click', () => {
  S.editorFindState.wholeWord = !S.editorFindState.wholeWord;
  updateEditorFindControls();
  runEditorFind({ selectMatch: true });
  $('#editor-find-query')?.focus();
});

$('#editor-find-regex')?.addEventListener('click', () => {
  S.editorFindState.regex = !S.editorFindState.regex;
  updateEditorFindControls();
  runEditorFind({ selectMatch: true });
  $('#editor-find-query')?.focus();
});

$('#editor-find-prev')?.addEventListener('click', () => {
  editorFindPrev();
  $('#editor-find-query')?.focus();
});

$('#editor-find-next')?.addEventListener('click', () => {
  editorFindNext();
  $('#editor-find-query')?.focus();
});

$('#editor-find-close')?.addEventListener('click', () => {
  closeEditorFindWidget();
});

$('#editor-find-toggle')?.addEventListener('click', () => {
  if (S.editorFindState.open) closeEditorFindWidget();
  else openEditorFindWidget();
});

/* ---------- git wiring ---------- */

$('#git-refresh')?.addEventListener('click', () => void renderGitPanel(true));

$('#git-commit')?.addEventListener('click', () => void gitCommitWithOptions());

$('#git-commit-options')?.addEventListener('click', (event) => {
  event.stopPropagation();
  showGitCommitMenu(event);
});

$('#git-sync')?.addEventListener('click', async () => {
  const button = $('#git-sync');
  if (button) button.disabled = true;
  try {
    await post('/api/workspace/git/sync', { taskId: gitTaskId(), rebase: false });
    await gitRefreshAfterAction('Cambios sincronizados.');
  } catch (error) { showNotice(error.message, true); }
  finally { if (button) button.disabled = false; }
});

$('#git-publish')?.addEventListener('click', async () => {
  const branch = S.gitState?.branch;
  if (!branch) return;
  try {
    await post('/api/workspace/git/push', { taskId: gitTaskId(), setUpstream: true, branch });
    await gitRefreshAfterAction(`Rama publicada: ${branch}`);
  } catch (error) { showNotice(error.message, true); }
});

$('#git-branch-actions')?.addEventListener('click', (event) => {
  event.stopPropagation();
  showGitBranchMenu(event);
});

$('#git-graph-toggle')?.addEventListener('click', () => toggleGitGraph());

$('#git-graph-refresh')?.addEventListener('click', () => void renderGitGraph());

$('#git-graph-more')?.addEventListener('click', () => { S.gitGraphLimit = Math.min(500, S.gitGraphLimit + 100); void renderGitGraph(); });

$('#git-graph-resize')?.addEventListener('pointerdown', (event) => {
  const handle = event.currentTarget;
  const panel = $('#git-graph-panel');
  const sidebar = panel?.closest('.sidebar-git');
  if (!(handle instanceof HTMLElement) || !(panel instanceof HTMLElement) || !(sidebar instanceof HTMLElement)) return;
  event.preventDefault();
  handle.setPointerCapture(event.pointerId);
  const startY = event.clientY;
  const startHeight = panel.getBoundingClientRect().height;
  const move = (moveEvent) => {
    const height = Math.max(180, Math.min(sidebar.clientHeight * 0.75, startHeight - (moveEvent.clientY - startY)));
    panel.style.setProperty('--git-graph-height', `${height}px`);
  };
  const stop = () => {
    handle.releasePointerCapture?.(event.pointerId);
    handle.removeEventListener('pointermove', move);
    handle.removeEventListener('pointerup', stop);
    handle.removeEventListener('pointercancel', stop);
  };
  handle.addEventListener('pointermove', move);
  handle.addEventListener('pointerup', stop, { once: true });
  handle.addEventListener('pointercancel', stop, { once: true });
});

$('#git-more')?.addEventListener('click', (event) => {
  event.stopPropagation();
  showGitMoreMenu(event);
});

if (S.brandHome) {
  S.brandHome.addEventListener('click', newChat);
  S.brandHome.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      newChat();
    }
  });
}

document.addEventListener('keydown', (event) => {
  const mod = event.ctrlKey || event.metaKey;
  if (mod && event.shiftKey && event.key.toLowerCase() === 'o') { event.preventDefault(); newChat(); }
  if (mod && event.shiftKey && event.key.toLowerCase() === 'f') { event.preventDefault(); setSidebarView('search'); focusSearchInput(); }
  if (mod && !event.shiftKey && event.key.toLowerCase() === 'f' && S.editorView) { event.preventDefault(); openEditorFindWidget(); }
  if (event.key === 'F3' && S.editorView) {
    event.preventDefault();
    if (!S.editorFindState.open) openEditorFindWidget();
    else if (event.shiftKey) editorFindPrev();
    else editorFindNext();
  }
  if (event.key === 'Escape' && S.editorFindState.open) {
    event.preventDefault();
    closeEditorFindWidget();
  }
  if (mod && !event.shiftKey && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    $('#search')?.focus();
    S.chordCtrlK = true;
    clearTimeout(S.chordTimeout);
    S.chordTimeout = setTimeout(() => { S.chordCtrlK = false; }, 2000);
  } else if (!mod && !event.shiftKey) {
    S.chordCtrlK = false;
  }
  if (mod && !event.shiftKey && event.key.toLowerCase() === 's' && S.editorView) { event.preventDefault(); void saveActiveEditor(); }
  if (event.shiftKey && event.altKey && event.key.toLowerCase() === 'r') {
    if (S.activeEditorPath) { event.preventDefault(); void revealInFileExplorer(S.activeEditorPath); }
  }
  if (event.shiftKey && event.altKey && event.key.toLowerCase() === 'e') {
    if (S.activeEditorPath) { event.preventDefault(); void openInTree(S.activeEditorPath); }
  }
  if (mod && event.shiftKey && event.key.toLowerCase() === 't') {
    if (S.closedEditorTabsHistory.length) { event.preventDefault(); void reopenLastClosedEditorTab(); }
  }
  if ((S.chordCtrlK && event.shiftKey && event.key === 'Enter') || (mod && event.shiftKey && event.key === 'Enter')) {
    if (S.activeEditorPath) { event.preventDefault(); S.chordCtrlK = false; togglePinEditorTab(S.activeEditorPath); }
  }
});

$('#workspace-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const applyButton = $('#apply-workspace');
  applyButton.disabled = true;
  try {
    const result = await post('/api/workspace/select', { workspacePath: $('#workspace-input').value.trim() });
    await activateWorkspace(result.workspacePath);
  } catch (error) { $('#workspace-error').textContent = error.message; $('#workspace-error').classList.remove('hidden'); }
  finally { applyButton.disabled = false; }
});

$('#browse-workspace').addEventListener('click', async () => {
  const browseButton = $('#browse-workspace');
  // While the Windows picker is open this button becomes "Cancelar selección", so it can never get stuck.
  if (S.picking) { try { await post('/api/workspace/pick/cancel'); } catch { /* the picker may already be closed */ } return; }
  S.picking = true;
  browseButton.textContent = 'Cancelar selección';
  $('#workspace-error').classList.add('hidden');
  try {
    const result = await post('/api/workspace/pick');
    if (result.cancelled) return;
    await activateWorkspace(result.workspacePath);
  } catch (error) { $('#workspace-error').textContent = error.message; $('#workspace-error').classList.remove('hidden'); }
  finally { S.picking = false; browseButton.textContent = 'Elegir carpeta…'; }
});

$('#workspace-dialog').addEventListener('close', () => { if (S.picking) void post('/api/workspace/pick/cancel').catch(() => undefined); });

$('#model-input').addEventListener('change', (event) => { onModelChange(event); void persistTaskConfig(); });

$('#effort-select').addEventListener('change', () => { onEffortChange(); void persistTaskConfig(); });

$('#effort-input').addEventListener('input', onEffortChange);

$('#effort-input').addEventListener('change', () => { onEffortChange(); void persistTaskConfig(); });

document.addEventListener('change', async (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  try {
    if (target.dataset.action === 'toggle-agent') {
      await post('/api/config/agent', { agent: target.dataset.agent, enabled: target.checked });
      await refresh(); return;
    }
    if (target.dataset.action === 'toggle-auto-approve') {
      const agentId = target.dataset.agent;
      const agentName = S.AGENT_NAMES[agentId] || agentId;
      if (target.checked) {
        const isCursor = agentId === 'cursor';
        const isCopilot = agentId === 'copilot';
        const ok = await confirmDialog({
          eyebrow: 'PERMISOS Y SEGURIDAD',
          title: `Auto-aprobar herramientas de ${agentName}`,
          message: isCursor
            ? `${agentName} se ejecutará con acceso total (--force --sandbox disabled) sin pedir permiso antes de ejecutar comandos o modificar archivos.`
            : isCopilot
              ? `${agentName} se ejecutará con acceso total (--allow-all --no-ask-user) sin pedir confirmación antes de ejecutar herramientas o modificar archivos.`
              : `${agentName} ejecutará comandos y editará archivos sin pedir permiso para el rol de Implementación.`,
          detail: (isCursor || isCopilot)
            ? 'Riesgoso: el agente tendrá control autónomo sin pedir confirmación en cada acción. Úsalo solo en entornos de desarrollo seguros o aislados.'
            : 'Los demás roles seguirán requiriendo aprobación. Puedes desactivar esta opción en cualquier momento.',
          confirmText: 'Activar auto-aprobación',
          cancelText: 'Cancelar',
          variant: 'warning',
          iconName: 'shield',
        });
        if (!ok) {
          target.checked = false;
          return;
        }
      }
      await post('/api/config/agent/auto-approve', { agent: agentId, enabled: target.checked });
      await refresh();
      showNotice(`Auto-aprobación ${target.checked ? 'activada' : 'desactivada'} para ${agentName}.`);
      return;
    }
    if (target.dataset.action === 'toggle-stage') {
      await post('/api/config/stage', { stageId: target.dataset.stage, enabled: target.checked });
      await refresh(); return;
    }
    if (target.dataset.action === 'set-role-profile') {
      await post('/api/config/role', { role: target.dataset.role, profileId: target.value });
      await refresh(); return;
    }
    if (target.dataset.action === 'set-role-model') {
      const config = await post('/api/config/role/model', { role: target.dataset.role, model: target.value.trim() || null });
      S.state.config = config;
      renderRolesNow();
      showNotice(`Modelo guardado para ${roleName(target.dataset.role)}.`); return;
    }
    if (target.dataset.action === 'set-role-effort') {
      const config = await post('/api/config/role/effort', { role: target.dataset.role, effort: target.value.trim() || null });
      S.state.config = config;
      renderRolesNow();
      showNotice(`Esfuerzo guardado para ${roleName(target.dataset.role)}.`); return;
    }
    if (target.dataset.action === 'set-gate') {
      const stageId = target.dataset.stage; const type = target.dataset.gate;
      const stage = S.state.config.pipeline.find((item) => item.id === stageId);
      if (!S.selectedTask && type !== 'review') {
        // No chat open: the selector edits this role's new-chat default (planning ships as optional approval).
        const defaults = S.state.config.newChatDefaults;
        const base = defaults?.gate ?? { human: 'required', consensus: 'optional' };
        const roleGates = defaults?.roleGates ?? { planner: { human: 'optional', consensus: 'optional' } };
        const current = roleGates[stage.role] ?? base;
        S.state.config = await post('/api/config/new-chat-gate', { human: current.human, consensus: current.consensus, [type]: target.value, role: stage.role }); render(); return;
      }
      if (S.selectedTask && type !== 'review' && (S.selectedTask.pipeline || []).some((item) => item.id === stageId)) {
        // This chat owns its gates, so the change applies to it only.
        const own = { human: getStageGateValue(stage, 'human'), consensus: getStageGateValue(stage, 'consensus'), [type]: target.value };
        S.selectedTask = await post(`/api/tasks/${encodeURIComponent(S.selectedTask.id)}/gate`, own); upsertTask(S.selectedTask); render(); return;
      }
      const gate = { ...stage.gate, [type]: target.value };
      await post('/api/config/gate', { stageId, ...gate }); await refresh(); return;
    }
    if (target.dataset.action === 'toggle-dependency' || target.dataset.action === 'toggle-parallel') {
      const stageId = target.dataset.stage;
      const stage = S.state.config.pipeline.find((item) => item.id === stageId);
      if (!stage) return;
      let dependsOn = [...stage.dependsOn];
      if (target.dataset.action === 'toggle-dependency') {
        const dependency = target.dataset.dependency;
        dependsOn = dependsOn.filter((id) => id !== dependency);
        if (target.checked) dependsOn.push(dependency);
        const selected = new Set(dependsOn);
        dependsOn = S.state.config.pipeline.filter((item) => selected.has(item.id)).map((item) => item.id);
      }
      const config = await post('/api/config/stage/options', {
        stageId, dependsOn,
        parallelSafe: target.dataset.action === 'toggle-parallel' ? target.checked : stage.parallelSafe,
      });
      S.state.config = config;
      renderRolesNow();
      const details = [...document.querySelectorAll('.stage-options')].find((item) => item.dataset.stage === stageId);
      if (details) details.open = true;
      return;
    }
  } catch (error) { showNotice(error.message, true); await refresh(); }
});

$('#refresh-models').addEventListener('click', () => void refreshModels({ force: true }));

$('#routing-auto')?.addEventListener('change', async (event) => {
  const toggle = event.target;
  try {
    await post('/api/config/routing', { ...(S.state?.config?.routing?.profile ? { profile: S.state.config.routing.profile } : {}), auto: toggle.checked });
    await refresh();
  } catch (error) { toggle.checked = !toggle.checked; showNotice(error.message, true); }
});

// Pipeline shape: turns stages on or off by role. The select goes back to its placeholder so it always acts as a command.
$('#pipeline-preset')?.addEventListener('change', async (event) => {
  const select = event.target;
  const preset = select.value;
  select.value = '';
  if (!preset) return;
  try {
    await post('/api/config/pipeline/preset', { preset });
    await refresh();
    showNotice('Forma del pipeline actualizada para las próximas tareas.');
  } catch (error) { showNotice(error.message, true); }
});

document.addEventListener('click', async (event) => {
  const target = event.target instanceof Element ? event.target.closest('[data-action]') : null;
  if (!target) return;
  const { action } = target.dataset;
  try {
    if (action === 'cycle-gate') {
      event.stopPropagation();
      await cycleStageGate(target.dataset.stage, target.dataset.gate);
      return;
    }
    if (action === 'open-file') { await openFileEditor(target.dataset.path); return; }
    if (action === 'search-toggle-file') {
      const path = target.dataset.path;
      if (S.searchState.expanded.has(path)) S.searchState.expanded.delete(path);
      else S.searchState.expanded.add(path);
      if (S.searchState.results) renderSearchResults(S.searchState.results);
      return;
    }
    if (action === 'search-open') {
      await openSearchMatch(
        target.dataset.path,
        Number(target.dataset.line),
        Number(target.dataset.column),
        Number(target.dataset.matchLength),
      );
      return;
    }
    if (action === 'search-replace-file') { event.stopPropagation(); await replaceSearch([target.dataset.path]); return; }
    if (action === 'open-file-tree') { await openFileEditor(target.dataset.path); await openInTree(target.dataset.path); return; }
    if (action === 'activate-editor-tab') { S.activeEditorPath = target.dataset.path; renderEditor(); return; }
    if (action === 'pin-editor-tab') { event.stopPropagation(); togglePinEditorTab(target.dataset.path); return; }
    if (action === 'close-editor-tab') { event.stopPropagation(); closeEditorTab(target.dataset.path); return; }
    if (action === 'git-init') {
      const ok = await confirmDialog({
        eyebrow: 'CONTROL DE VERSIONES', title: '¿Inicializar repositorio?', message: 'Se creará un repositorio Git en este proyecto.',
        detail: 'No se modifican tus archivos; solo se añade la carpeta .git.', confirmText: 'Inicializar', cancelText: 'Cancelar', variant: 'accent', iconName: 'git',
      });
      if (!ok) return;
      await post('/api/workspace/git/init', { taskId: gitTaskId() });
      showNotice('Repositorio Git inicializado.');
      await renderGitPanel(true);
      refreshTree();
      return;
    }
    if (action === 'git-open') { await openFileEditor(target.dataset.path); return; }
    if (action === 'git-stage') { await post('/api/workspace/git/stage', { taskId: gitTaskId(), paths: [target.dataset.path] }); await renderGitPanel(true); refreshTree(); return; }
    if (action === 'git-unstage') { await post('/api/workspace/git/unstage', { taskId: gitTaskId(), paths: [target.dataset.path] }); await renderGitPanel(true); return; }
    if (action === 'git-stage-group' || action === 'git-unstage-group') {
      // The bulk button lives inside the group <summary>; keep the click from toggling the section.
      event.preventDefault();
      event.stopPropagation();
      const paths = (gitGroups(S.gitState)[target.dataset.group] || []).map((file) => file.path);
      if (paths.length) {
        await post(action === 'git-stage-group' ? '/api/workspace/git/stage' : '/api/workspace/git/unstage', { taskId: gitTaskId(), paths });
        await renderGitPanel(true);
        if (action === 'git-stage-group') refreshTree();
      }
      return;
    }
    if (action === 'git-discard') {
      const mode = target.dataset.mode || 'worktree';
      const removing = mode === 'untracked';
      const ok = await confirmDialog({
        eyebrow: removing ? 'ELIMINAR' : 'DESCARTAR',
        title: removing ? '¿Eliminar archivo sin seguimiento?' : '¿Descartar cambios?',
        message: removing
          ? `Se eliminará «${target.dataset.path}».`
          : `Se revertirán los cambios ${mode === 'staged' ? 'preparados' : 'sin preparar'} de «${target.dataset.path}».`,
        detail: 'Esta acción no se puede deshacer.',
        confirmText: removing ? 'Eliminar' : 'Descartar',
        cancelText: 'Cancelar',
        variant: 'danger',
        iconName: removing ? 'trash' : 'undo',
      });
      if (!ok) return;
      await post('/api/workspace/git/discard', { taskId: gitTaskId(), paths: [target.dataset.path], mode });
      if (removing) closeEditorTabsUnder(target.dataset.path);
      await renderGitPanel(true); refreshTree();
      await reloadEditorTabs({ paths: [target.dataset.path], closeMissing: true });
      return;
    }
    if (action === 'copy-change-path') {
      event.stopPropagation();
      await copyText(target.dataset.path || '', target);
      return;
    }
    if (action === 'copy-change-diff') {
      event.stopPropagation();
      const filePath = target.dataset.path;
      const file = (S.taskChanges.files || []).find((f) => f.path === filePath);
      let diffText = file?.latestDiff || '';
      if (!diffText && file?.hunks?.length) {
        diffText = file.hunks.map((h) => `${h.header}\n${h.lines.map((l) => `${l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' '}${l.text ?? l.content ?? ''}`).join('\n')}`).join('\n');
      }
      await copyText(diffText, target);
      return;
    }
    if (action === 'open-changes-file') { openChangesFile(target.dataset.path); closeSidebar(); return; }
    if (action === 'copy-terminal') {
      // Keep the copy press from toggling the terminal accordion it sits inside.
      event.preventDefault();
      event.stopPropagation();
      const proc = (S.taskTerminals || []).find((t) => (t.processId || t.id) === target.dataset.terminal);
      await copyText(proc?.output || '', target);
      return;
    }
    if (action === 'stage-feedback' || action === 'stage-edit') { await openStageDialog(action === 'stage-edit' ? 'edit' : 'feedback', target.dataset.stage); return; }
    if (action === 'status-filter') { S.statusFilter = target.dataset.filter; renderHistory(); return; }
    if (action === 'suggestion') { $('#message').value = target.dataset.text; autoGrow(); await submitMessage(); return; }
    if (action === 'select-task') { if (!(event.target instanceof Element && event.target.closest('.rename-input'))) await selectTask(target.dataset.task); return; }
    if (action === 'rename-task') { event.stopPropagation(); startRename(target.dataset.task); return; }
    if (action === 'archive-task') {
      event.stopPropagation();
      const updated = await post(`/api/tasks/${encodeURIComponent(target.dataset.task)}/archive`, { archived: target.dataset.archived === 'true' });
      upsertTask(updated);
      if (updated.archived && updated.id === S.selectedTaskId && !$('#show-archived').checked) newChat(); else render();
      return;
    }
    if (action === 'hide-message' || action === 'hide-interaction') {
      const hiding = target.dataset.hidden === 'true';
      if (hiding) S.showHidden = false;
      S.selectedTask = await post(`/api/tasks/${encodeURIComponent(S.selectedTask.id)}/${action}`, { index: Number(target.dataset.index), hidden: hiding });
      upsertTask(S.selectedTask); render(); return;
    }
    if (action === 'rewind') { await openRewind(target.dataset.checkpoint); return; }
    if (action === 'rewind-stage') { await openStageRewind(target.dataset.stage); return; }
    if (action === 'rewind-undo') {
      const ok = await confirmDialog({
        eyebrow: 'REBOBINAR',
        title: '¿Deshacer el rebobinado?',
        message: 'Los archivos volverán al estado que tenían justo antes de rebobinar y las interacciones ocultas se muestran de nuevo.',
        detail: 'Se restaurará la instantánea guardada antes de aplicar el rebobinado.',
        confirmText: 'Deshacer rebobinado',
        cancelText: 'Cancelar',
        variant: 'warning',
        iconName: 'undo',
      });
      if (!ok) return;
      S.selectedTask = await post(`/api/tasks/${encodeURIComponent(S.selectedTask.id)}/rewind-undo`);
      upsertTask(S.selectedTask);
      render();
      showNotice('Rebobinado deshecho.');
      return;
    }
    if (action === 'edit-message') {
      S.editingMessageIndex = Number(target.dataset.index);
      render();
      const textarea = $(`[data-index="${S.editingMessageIndex}"] .message-edit-input`);
      if (textarea) {
        textarea.focus();
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        textarea.style.height = 'auto';
        textarea.style.height = `${Math.min(300, Math.max(72, textarea.scrollHeight))}px`;
      }
      return;
    }
    if (action === 'switch-branch') {
      if (!target.dataset.branch) return;
      resetTurnObservability();
      S.selectedTask = await post(`/api/tasks/${encodeURIComponent(S.selectedTask.id)}/switch-branch`, { index: Number(target.dataset.index), branchId: target.dataset.branch });
      upsertTask(S.selectedTask);
      render();
      return;
    }
    if (action === 'cancel-edit-message') {
      S.editingMessageIndex = null;
      render();
      return;
    }
    if (action === 'submit-edit-message') {
      const form = target.closest('.message-edit-form');
      if (form) form.requestSubmit();
      return;
    }
    if (action === 'apply-code') {
      const block = target.closest('.code-block');
      const path = target.dataset.path;
      const ok = await confirmDialog({ title: 'Aplicar código', message: `Se escribirá este bloque completo en ${path}, reemplazando su contenido.`, confirmText: 'Aplicar', iconName: 'edit' });
      if (!ok) return;
      try {
        await post('/api/workspace/file', { taskId: S.selectedTaskId || null, path, content: block.querySelector('code').textContent });
        showNotice(`Aplicado en ${path}.`);
        const open = S.editorTabs.find((tab) => tab.path === path);
        if (open) { open.content = block.querySelector('code').textContent; open.original = open.content; open.dirty = false; }
      } catch (error) { showNotice(error.message, true); }
      return;
    }
    if (action === 'copy-code') { await copyText(target.closest('.code-block').querySelector('code').textContent, target); return; }
    if (action === 'copy-message') { await copyText(S.selectedTask.messages[Number(target.dataset.index)]?.content || '', target); return; }
    if (action === 'regenerate') {
      resetTurnObservability();
      S.selectedTask = await post(`/api/tasks/${encodeURIComponent(S.selectedTask.id)}/regenerate`);
      upsertTask(S.selectedTask);
      forceFollowMessages();
      render();
      return;
    }
    if (action === 'resolve-approval') {
      resetTurnObservability();
      await post(`/api/tasks/${encodeURIComponent(S.selectedTask.id)}/approve`, { approvalId: target.dataset.approval, decision: target.dataset.decision });
      await refresh();
      return;
    }
    if (action === 'interrupt-task') { await post(`/api/tasks/${encodeURIComponent(S.selectedTask.id)}/interrupt`); await refresh(); return; }
    if (action === 'resume-task') {
      resetTurnObservability();
      target.disabled = true;
      S.selectedTask = await post(`/api/tasks/${encodeURIComponent(S.selectedTask.id)}/resume`);
      upsertTask(S.selectedTask);
      S.stickToBottom = true;
      render();
      return;
    }
    if (action === 'move-stage') {
      const index = S.state.config.pipeline.findIndex((stage) => stage.id === target.dataset.stage);
      const next = index + (target.dataset.direction === 'up' ? -1 : 1);
      if (next < 0 || next >= S.state.config.pipeline.length) return;
      const before = target.dataset.direction === 'up' ? S.state.config.pipeline[next].id : S.state.config.pipeline[next + 1]?.id ?? null;
      await post('/api/config/move', { stageId: target.dataset.stage, beforeStageId: before }); await refresh(); return;
    }
    if (action === 'artifact') {
      const result = await api(`/api/artifact?taskId=${encodeURIComponent(S.selectedTask.id)}&artifactId=${encodeURIComponent(target.dataset.artifact)}`);
      S.activeArtifact = { path: result.path || target.dataset.artifact, content: result.content || '' };
      $('#artifact-title').textContent = S.activeArtifact.path;
      const meta = $('#artifact-meta'); meta.replaceChildren();
      const metaLine = (label, iso, who) => {
        const item = element('span', 'artifact-meta-item');
        item.append(element('strong', '', label), document.createTextNode(` ${fullDate(iso) || '—'}`));
        if (who) item.append(document.createTextNode(` · ${who}`));
        return item;
      };
      meta.append(metaLine('Creado', result.createdAt, result.createdBy), metaLine('Última edición', result.modifiedAt, result.updatedBy));
      $('#artifact-content').textContent = result.content;
      $('#artifact-dialog').showModal(); return;
    }
  } catch (error) { showNotice(error.message, true); await refresh({ quiet: true }); }
});

$('#editor-pin-toggle')?.addEventListener('click', () => {
  if (S.activeEditorPath) togglePinEditorTab(S.activeEditorPath);
});

$('#editor-tabs')?.addEventListener('contextmenu', (event) => {
  if (event.target instanceof Element && event.target.closest('.editor-tab')) return;
  event.preventDefault();
  event.stopPropagation();
  showContextMenu(event.clientX, event.clientY, [
    S.closedEditorTabsHistory.length ? { label: 'Reabrir pestaña cerrada', icon: 'undo', onSelect: () => void reopenLastClosedEditorTab() } : null,
    S.editorTabs.length ? { label: 'Cerrar todos los no fijados', icon: 'close', onSelect: () => void closeAllUnpinnedTabs() } : null,
    S.editorTabs.some((t) => !t.dirty && !t.pinned) ? { label: 'Cerrar guardados', icon: 'close', onSelect: () => void closeEditorTabs(S.editorTabs.filter((t) => !t.dirty && !t.pinned).map((t) => t.path)) } : null,
    S.editorTabs.length ? { label: 'Cerrar todos', icon: 'close', onSelect: () => void closeAllEditorTabs() } : null,
  ]);
});

document.addEventListener('submit', async (event) => {
  const form = event.target;
  if (!(form instanceof HTMLElement) || !form.classList.contains('message-edit-form') || !S.selectedTask) return;
  event.preventDefault();
  const textarea = form.querySelector('.message-edit-input');
  const idx = Number(form.dataset.index);
  const prompt = textarea?.value?.trim();
  if (!prompt || !Number.isInteger(idx)) return;
  const submitBtn = form.querySelector('.message-edit-submit');
  if (submitBtn) submitBtn.disabled = true;
  try {
    resetTurnObservability();
    S.selectedTask = await post(`/api/tasks/${encodeURIComponent(S.selectedTask.id)}/edit-prompt`, { index: idx, prompt });
    S.editingMessageIndex = null;
    upsertTask(S.selectedTask);
    forceFollowMessages();
    render();
  } catch (err) {
    showNotice(err.message, true);
    if (submitBtn) submitBtn.disabled = false;
  }
});

document.addEventListener('keydown', (event) => {
  const target = event.target;
  if (target instanceof HTMLTextAreaElement && target.classList.contains('message-edit-input')) {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      const form = target.closest('.message-edit-form');
      if (form) form.requestSubmit();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      S.editingMessageIndex = null;
      render();
      return;
    }
  }
  if ((event.key === 'Enter' || event.key === ' ') && target instanceof HTMLElement && target.classList.contains('history-item')) {
    event.preventDefault(); void selectTask(target.dataset.task);
  }
});

document.addEventListener('input', (event) => {
  const target = event.target;
  if (target instanceof HTMLTextAreaElement && target.classList.contains('message-edit-input')) {
    target.style.height = 'auto';
    target.style.height = `${Math.min(360, Math.max(72, target.scrollHeight))}px`;
  }
});

setInterval(tickElapsed, 1000);
// Re-anchor the "scroll to bottom" button whenever the composer or an approval card changes height.

if (S.composerZone && typeof ResizeObserver === 'function') new ResizeObserver(() => updateScrollButton()).observe(S.composerZone);

initTooltips();
void initI18n().then(() => {
  rebuildAppMenuItems();
  buildAppMenu();
  applySidebarView();
  renderThemeToggle();
});
onLocaleChange(() => {
  rebuildAppMenuItems();
  if (!S.appMenu.classList.contains('hidden')) buildAppMenu();
  applySidebarView();
  renderThemeToggle();
});
initGlobalActionBar({
  onThemeChange: () => {
    window.dispatchEvent(new CustomEvent('asteroide:theme-changed'));
  },
  onOpenMenu: (trigger) => {
    if (S.appMenu.classList.contains('hidden')) {
      rebuildAppMenuItems();
      openAppMenu(trigger);
      void refreshAvailableLocales().then(() => {
        if (!S.appMenu.classList.contains('hidden')) {
          rebuildAppMenuItems();
          buildAppMenu();
        }
      });
    } else {
      closeAppMenu();
    }
  },
  onToggleRadarPanel: () => {
    $('#radar-chat-btn')?.click();
  },
});
initRadarMode();
initFullscreen();
initPipControls({ onChange: () => { if (!S.appMenu.classList.contains('hidden')) { rebuildAppMenuItems(); buildAppMenu(); } } });
initRemoteControls({ onChange: () => { if (!S.appMenu.classList.contains('hidden')) { rebuildAppMenuItems(); buildAppMenu(); } } });
initTelemetryControls();

S.restoredSession = readReloadSession();

if (S.restoredSession) {
  if (S.restoredSession.taskId) S.selectedTaskId = S.restoredSession.taskId;
  const restoredTab = typeof S.restoredSession.tab === 'string' ? S.restoredSession.tab : '';
  if (restoredTab && document.querySelector(`.drawer-tab[data-tab="${CSS.escape(restoredTab)}"]`)) S.activeTab = restoredTab;
  if (S.restoredSession.sidebarView === 'tree' || S.restoredSession.sidebarView === 'git' || S.restoredSession.sidebarView === 'search') S.sidebarView = S.restoredSession.sidebarView;
}

initDrawer(!(S.restoredSession && S.restoredSession.drawer === false));

setTab(S.activeTab);

applySidebarView();

setConnection(false);

connectEvents();

loadDraft();

setupPwa({ onNewChat: newChat, onSetDrawer: setDrawer, onShowNotice: showNotice });

window.addEventListener('pagehide', persistSession);

void refresh().then(() => {
  loadDraft();
  if (S.restoredSession) {
    if (S.sidebarView !== 'conversations') setSidebarView(S.sidebarView);
  }
  // Pinned tabs live in localStorage so they survive reload AND hard refresh,
  // while the session (open unpinned tabs) only survives a soft reload.
  // Always restore the union so pinned files are visible without reopening them manually.
  const sessionFiles = Array.isArray(S.restoredSession?.editorFiles) ? S.restoredSession.editorFiles : [];
  const pinnedFiles = [...S.pinnedTabPaths];
  const filesToRestore = [...new Set([...pinnedFiles, ...sessionFiles])];
  if (filesToRestore.length) {
    const sessionActive = S.restoredSession?.activeFile;
    const activeToRestore = filesToRestore.includes(sessionActive) ? sessionActive : filesToRestore[0];
    void restoreEditorTabs(filesToRestore, activeToRestore);
  }
  schedulePoll();
});


