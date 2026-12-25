/** File editor (SRP: tabs, viewer and persistence only; find widget lives in editor-find.js). */
import { S } from './state.js';
import { api, post } from './api.js';
import { forceFollowMessages } from './chat-view.js';
import { currentWorkspace } from './composer.js';
import { closeEditorFindWidget, revealEditorLine, runEditorFind } from './editor-find.js';
import { refreshGitIfVisible } from './git-ops.js';
import { gitTaskId } from './git-panel.js';
import { updateScrollButton } from './render.js';
import { setDrawer, setSidebarView, setTab } from './shell.js';
import { persistSession } from './state.js';
import { revealInFileExplorer, searchInDirectory, showContextMenu } from './tree-ops.js';
import { expandTreePath, parentDirOf, renderSidebarTree, setTreeChangedOnly, setTreeRootCollapsed } from './tree-view.js';
import { showNotice } from './ui.js';
import { confirmDialog } from './confirm.js';
import { $, element, icon, safeStorage } from './dom.js';
import { highlightCode, languageFor } from './editor-highlighter.js';

export function savePinnedTabs() {
  safeStorage('set', 'swe-pinned-tabs', JSON.stringify([...S.pinnedTabPaths]));
}

/** Closing a tab removes its pin so it does not reopen on the next reload/hard refresh. */
export function forgetPinnedTabs(paths) {
  let changed = false;
  for (const path of paths || []) {
    if (S.pinnedTabPaths.delete(path)) changed = true;
  }
  if (changed) savePinnedTabs();
}

export function sortEditorTabs() {
  const pinned = S.editorTabs.filter((tab) => tab.pinned);
  const unpinned = S.editorTabs.filter((tab) => !tab.pinned);
  S.editorTabs.splice(0, S.editorTabs.length, ...pinned, ...unpinned);
}

export function togglePinEditorTab(path) {
  const tab = S.editorTabs.find((item) => item.path === path);
  if (!tab) return;
  tab.pinned = !tab.pinned;
  if (tab.pinned) S.pinnedTabPaths.add(tab.path);
  else S.pinnedTabPaths.delete(tab.path);
  savePinnedTabs();
  sortEditorTabs();
  renderEditorTabs();
  updateEditorStatus();
}

export async function reopenLastClosedEditorTab() {
  const last = S.closedEditorTabsHistory.pop();
  if (last) await openFileEditor(last);
}

export async function closeAllUnpinnedTabs() {
  const unpinned = S.editorTabs.filter((tab) => !tab.pinned).map((tab) => tab.path);
  await closeEditorTabs(unpinned, { title: '¿Cerrar pestañas no fijadas?', message: 'Hay pestañas no fijadas con cambios sin guardar.' });
}

export function editorTab() { return S.editorTabs.find((tab) => tab.path === S.activeEditorPath) || null; }

/** Highlight, in the file tree, the row that matches the file currently open in the editor. */

export function updateTreeSelection() {
  for (const row of document.querySelectorAll('#sidebar-tree-body .tree-file-row')) {
    row.classList.toggle('selected', !!S.activeEditorPath && row.dataset.path === S.activeEditorPath);
  }
}

/** Opening a file moves the chat into its drawer tab and frees the centre column for the editor. */

export function enterEditorView() {
  if (S.editorView) return;
  S.editorView = true;
  const chatMain = document.querySelector('#shell > .chat');
  const host = $('#chat-host');
  if (chatMain && host) host.append(chatMain);
  // In the drawer there is no room for the tool row inside the footer; lift it above the input.
  const composer = $('#composer');
  const tools = $('#composer-tools');
  const message = composer?.querySelector('.composer-message');
  if (composer && tools && message && tools.parentElement !== composer) composer.insertBefore(tools, message);
  $('#editor')?.classList.remove('hidden');
  $('#shell')?.classList.add('editor-open');
  document.querySelector('.drawer-tab[data-tab="chat"]')?.classList.remove('hidden');
  // On phones the drawer is full-screen, so it would cover the editor; let the user open it on demand.
  if (window.innerWidth > 820) { setDrawer(true); setTab('chat'); }
}

/** Closing every file returns the chat to the centre column. */

export function exitEditorView() {
  if (!S.editorView) return;
  S.editorView = false;
  const chatMain = document.querySelector('#chat-host > .chat');
  if (chatMain) $('#drawer')?.before(chatMain);
  // Put the tool row back inside the composer footer for the centred chat layout.
  const footer = document.querySelector('.composer-footer');
  const tools = $('#composer-tools');
  if (footer && tools) footer.insertBefore(tools, footer.firstChild);
  $('#editor')?.classList.add('hidden');
  closeEditorFindWidget();
  $('#shell')?.classList.remove('editor-open');
  if (S.activeTab === 'chat') setTab('metrics');
  document.querySelector('.drawer-tab[data-tab="chat"]')?.classList.add('hidden');
  forceFollowMessages();
  updateScrollButton();
}

export function renderEditorTabs() {
  const bar = $('#editor-tabs');
  if (!bar) return;
  bar.replaceChildren();
  for (const tab of S.editorTabs) {
    const isCurrent = tab.path === S.activeEditorPath;
    const item = element('div', `editor-tab${isCurrent ? ' active' : ''}${tab.dirty ? ' dirty' : ''}${tab.pinned ? ' pinned' : ''}`);
    item.dataset.action = 'activate-editor-tab';
    item.dataset.path = tab.path;
    item.setAttribute('role', 'tab');
    item.title = `${tab.path}${tab.pinned ? ' (Fijado)' : ''}`;
    item.addEventListener('contextmenu', (event) => showEditorTabContextMenu(event, tab.path));
    item.append(icon('file', 'editor-tab-icon'), element('span', 'editor-tab-name', tab.name));

    const pinBtn = element('button', 'editor-tab-pin');
    pinBtn.type = 'button';
    pinBtn.dataset.action = 'pin-editor-tab';
    pinBtn.dataset.path = tab.path;
    pinBtn.title = tab.pinned ? 'Desfijar pestaña (Ctrl+K Shift+Enter)' : 'Fijar pestaña (Ctrl+K Shift+Enter)';
    pinBtn.setAttribute('aria-label', pinBtn.title);
    pinBtn.append(icon(tab.pinned ? 'pin' : 'pin', 'editor-tab-pin-icon'));
    item.append(pinBtn);

    const close = element('button', 'editor-tab-close');
    close.type = 'button';
    close.dataset.action = 'close-editor-tab';
    close.dataset.path = tab.path;
    close.setAttribute('aria-label', `Cerrar ${tab.name}`);
    close.append(icon('close'));
    item.append(close);
    bar.append(item);
  }
  const active = bar.querySelector('.editor-tab.active');
  if (active) requestAnimationFrame(() => active.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
}

export function renderEditorBreadcrumb(tab) {
  const crumb = $('#editor-breadcrumb');
  if (!crumb) return;
  crumb.replaceChildren();
  const parts = tab.path.split('/');
  parts.forEach((part, index) => {
    if (index) crumb.append(element('span', 'crumb-sep', '/'));
    crumb.append(element('span', index === parts.length - 1 ? 'crumb-current' : 'crumb', part));
  });
}

export function renderEditorHighlight() {
  const tab = editorTab();
  const code = $('#editor-code');
  if (!tab || !code) return;
  if (tab.binary) {
    code.innerHTML = '';
    return;
  }
  const highlighted = tab.content ? highlightCode(tab.content, tab.language) : '';
  code.innerHTML = (tab.content.endsWith('\n') || !tab.content) ? `${highlighted}\n` : highlighted;
}

export function clearEditorSearchTarget() {
  const line = $('#editor-search-line');
  line?.classList.add('hidden');
  const gutter = $('#editor-gutter');
  gutter?.querySelector('.editor-line-no.search-target')?.classList.remove('search-target');
}

export function setEditorSearchTarget(lineNumber) {
  const line = $('#editor-search-line');
  const gutter = $('#editor-gutter');
  const target = Math.max(1, Number(lineNumber) || 1);
  const lineTop = 12 + (target - 1) * 20;
  if (line) {
    line.style.top = `${lineTop}px`;
    line.classList.remove('hidden');
  }
  const lineNode = gutter?.children[target - 1];
  if (lineNode) lineNode.classList.add('search-target');
}

export function renderEditorGutter() {
  const tab = editorTab();
  const gutter = $('#editor-gutter');
  if (!tab || !gutter) return;
  const lines = tab.binary ? 0 : (tab.content ? tab.content.split('\n').length : 1);
  if (gutter.childElementCount === lines) return;
  const fragment = document.createDocumentFragment();
  for (let index = 1; index <= lines; index += 1) fragment.append(element('div', 'editor-line-no', String(index)));
  gutter.replaceChildren(fragment);
}

export function syncEditorScroll() {
  const scroll = $('#editor-scroll');
  const gutter = $('#editor-gutter');
  if (!scroll || !gutter) return;
  gutter.scrollTop = scroll.scrollTop;
  const input = $('#editor-input');
  if (input && (input.scrollTop || input.scrollLeft)) {
    input.scrollTop = 0;
    input.scrollLeft = 0;
  }
}

export function updateEditorStatus() {
  const tab = editorTab();
  if (!tab) return;
  const status = $('#editor-status');
  const save = $('#editor-save');
  const pinBtn = $('#editor-pin-toggle');
  if (status) status.textContent = tab.dirty ? 'Sin guardar' : `${Math.max(1, Math.round(tab.content.length / 1024))} KB`;
  if (save) save.disabled = !tab.dirty || tab.binary || tab.truncated;
  if (pinBtn) {
    pinBtn.classList.toggle('active', !!tab.pinned);
    pinBtn.title = tab.pinned ? 'Desfijar pestaña (Ctrl+K Shift+Enter)' : 'Fijar pestaña (Ctrl+K Shift+Enter)';
    const text = pinBtn.querySelector('span');
    if (text) text.textContent = tab.pinned ? 'Fijado' : 'Fijar';
  }
}

/** Render a unified diff (git output) with the same visual style as the changes viewer. */

export function renderUnifiedDiff(diffText) {
  const viewer = element('div', 'diff-code-viewer');
  if (!diffText || !diffText.trim()) {
    viewer.append(element('div', 'diff-empty-viewer', 'Sin cambios respecto a HEAD.'));
    return viewer;
  }
  let oldLn = 0;
  let newLn = 0;
  let inHunk = false;
  for (const raw of diffText.split(/\r?\n/)) {
    if (raw.startsWith('@@')) {
      inHunk = true;
      const match = raw.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (match) { oldLn = Number(match[1]); newLn = Number(match[2]); }
      viewer.append(element('div', 'diff-line line-hunk', raw));
      continue;
    }
    // Hide the per-file git header (diff --git, index, mode, ---/+++ …) so only the hunks are shown.
    if (!inHunk && (/^(diff --git |index |new file mode |deleted file mode |old mode |new mode |similarity index |dissimilarity index |rename from |rename to |copy from |copy to )/.test(raw) || raw.startsWith('--- ') || raw.startsWith('+++ '))) continue;
    if (raw.startsWith('+') && !raw.startsWith('+++')) {
      const row = element('div', 'diff-line line-add');
      row.append(element('span', 'diff-ln', ''), element('span', 'diff-ln', String(newLn++)), element('span', 'diff-sign', '+'), element('span', 'diff-content', raw.slice(1)));
      viewer.append(row);
      continue;
    }
    if (raw.startsWith('-') && !raw.startsWith('---')) {
      const row = element('div', 'diff-line line-del');
      row.append(element('span', 'diff-ln', String(oldLn++)), element('span', 'diff-ln', ''), element('span', 'diff-sign', '-'), element('span', 'diff-content', raw.slice(1)));
      viewer.append(row);
      continue;
    }
    if (raw.startsWith(' ')) {
      const row = element('div', 'diff-line line-ctx');
      row.append(element('span', 'diff-ln', String(oldLn++)), element('span', 'diff-ln', String(newLn++)), element('span', 'diff-sign', ' '), element('span', 'diff-content', raw.slice(1)));
      viewer.append(row);
      continue;
    }
    if (!raw) continue;
    viewer.append(element('div', 'diff-line line-meta', raw));
  }
  return viewer;
}

export async function showEditorDiff(tab) {
  const pane = $('#editor-diff');
  if (!pane) return;
  const token = ++S.editorDiffToken;
  pane.replaceChildren(element('div', 'diff-empty-viewer', 'Cargando diff…'));
  try {
    const params = new URLSearchParams({ path: tab.path, mode: tab.diffMode || 'head' });
    const taskId = gitTaskId();
    if (taskId) params.set('taskId', taskId);
    const result = await api(`/api/workspace/git/diff?${params.toString()}`);
    if (token !== S.editorDiffToken) return;
    pane.replaceChildren(renderUnifiedDiff(result.diff || ''));
  } catch (error) {
    if (token !== S.editorDiffToken) return;
    pane.replaceChildren(element('div', 'diff-empty-viewer', error.message || 'No se pudo obtener el diff.'));
  }
}

export function renderEditor() {
  persistSession();
  const tab = editorTab();
  if (!tab) { exitEditorView(); renderEditorTabs(); updateTreeSelection(); return; }
  enterEditorView();
  renderEditorTabs();
  renderEditorBreadcrumb(tab);
  const notice = $('#editor-notice');
  const gutter = $('#editor-gutter');
  const scroll = document.querySelector('.editor-scroll');
  const diffPane = $('#editor-diff');
  const diffToggle = $('#editor-diff-toggle');
  if (notice) {
    if (tab.binary) { notice.textContent = 'Archivo binario: no se puede editar como texto.'; notice.classList.remove('hidden'); }
    else if (tab.truncated) { notice.textContent = 'Archivo demasiado grande: solo se muestran los primeros 2 MiB; la edición está deshabilitada.'; notice.classList.remove('hidden'); }
    else notice.classList.add('hidden');
  }
  if (diffToggle) diffToggle.classList.toggle('active', !!tab.diff);
  if (tab.diff) {
    clearEditorSearchTarget();
    gutter?.classList.add('hidden');
    scroll?.classList.add('hidden');
    diffPane?.classList.remove('hidden');
    updateEditorStatus();
    updateTreeSelection();
    void showEditorDiff(tab);
    return;
  }
  gutter?.classList.remove('hidden');
  scroll?.classList.remove('hidden');
  diffPane?.classList.add('hidden');
  const input = $('#editor-input');
  const readOnly = tab.binary || tab.truncated;
  input.value = tab.content;
  input.readOnly = readOnly;
  input.scrollTop = 0;
  input.scrollLeft = 0;
  if (scroll) { scroll.scrollTop = 0; scroll.scrollLeft = 0; }
  clearEditorSearchTarget();
  renderEditorHighlight();
  renderEditorGutter();
  updateEditorStatus();
  syncEditorScroll();
  updateTreeSelection();
  if (S.editorFindState.open) runEditorFind({ keepIndex: true });
}

export async function openFileEditor(relPath, {
  quiet = false, revealLine = 0, revealColumn = 0, matchLength = 0,
} = {}) {
  const target = String(relPath || '').replaceAll('\\', '/').replace(/^\/+/, '');
  if (!target) return;
  let tab = S.editorTabs.find((item) => item.path === target);
  if (!tab) {
    try {
      const params = new URLSearchParams({ path: target });
      if (S.selectedTaskId) params.set('taskId', S.selectedTaskId);
      const result = await api(`/api/workspace/file?${params.toString()}`);
      const name = target.split('/').pop() || target;
      tab = {
        path: target, name, content: result.content || '', original: result.content || '',
        dirty: false, binary: result.binary === true, truncated: result.truncated === true, language: languageFor(name), diff: false,
        pinned: S.pinnedTabPaths.has(target),
      };
      S.editorTabs.push(tab);
      sortEditorTabs();
    } catch (error) { if (!quiet) showNotice(error.message, true); return; }
  }
  S.activeEditorPath = target;
  renderEditor();
  if (revealLine > 0) {
    requestAnimationFrame(() => {
      revealEditorLine(tab, revealLine, revealColumn, matchLength);
    });
  }
}

export async function restoreEditorTabs(paths, activePath) {
  for (const entry of paths || []) await openFileEditor(entry, { quiet: true });
  if (activePath && S.editorTabs.some((tab) => tab.path === activePath)) { S.activeEditorPath = activePath; renderEditor(); }
}

/** Open a file in the editor and reveal it in the sidebar's project tree. */

export async function openInTree(relPath) {
  const path = String(relPath || '').replaceAll('\\', '/').replace(/^\/+/, '');
  S.userManuallyChangedSidebarView = true;
  setTreeChangedOnly(false);
  setSidebarView('tree');
  if (S.treeRootCollapsed) setTreeRootCollapsed(false);
  if (!path) return;
  await expandTreePath(parentDirOf(path));
  S.renderSigs.delete('sidebar-tree');
  await renderSidebarTree();
  requestAnimationFrame(() => {
    updateTreeSelection();
    const row = document.querySelector(`#sidebar-tree-body .tree-file-row[data-path="${CSS.escape(path)}"]`);
    row?.scrollIntoView({ block: 'nearest' });
  });
}

export async function closeEditorTab(path) {
  const index = S.editorTabs.findIndex((item) => item.path === path);
  if (index < 0) return;
  const tab = S.editorTabs[index];
  if (tab.dirty) {
    const ok = await confirmDialog({
      eyebrow: 'SIN GUARDAR', title: '¿Cerrar sin guardar?', message: `«${tab.name}» tiene cambios sin guardar.`,
      detail: 'Se perderán los cambios no guardados.', confirmText: 'Cerrar sin guardar', cancelText: 'Cancelar', variant: 'warning', iconName: 'alert',
    });
    if (!ok) return;
  }
  const current = S.editorTabs.findIndex((item) => item.path === path);
  if (current < 0) return;
  S.closedEditorTabsHistory.push(path);
  if (S.closedEditorTabsHistory.length > 50) S.closedEditorTabsHistory.shift();
  S.editorTabs.splice(current, 1);
  forgetPinnedTabs([path]);
  if (S.activeEditorPath === path) S.activeEditorPath = S.editorTabs[Math.min(current, S.editorTabs.length - 1)]?.path ?? null;
  renderEditor();
}

export async function closeEditorTabs(paths, { force = false, title = '¿Cerrar archivos sin guardar?', message = 'Hay archivos abiertos con cambios sin guardar.' } = {}) {
  const targets = new Set(paths);
  if (!targets.size) return;
  const dirty = S.editorTabs.some((tab) => targets.has(tab.path) && tab.dirty);
  if (!force && dirty) {
    const ok = await confirmDialog({
      eyebrow: 'SIN GUARDAR', title, message,
      detail: 'Se perderán los cambios no guardados.', confirmText: 'Cerrar archivos', cancelText: 'Cancelar',
      variant: 'warning', iconName: 'alert',
    });
    if (!ok) return;
  }
  for (const p of paths) S.closedEditorTabsHistory.push(p);
  if (S.closedEditorTabsHistory.length > 50) S.closedEditorTabsHistory.splice(0, S.closedEditorTabsHistory.length - 50);
  const activeIndex = S.editorTabs.findIndex((tab) => tab.path === S.activeEditorPath);
  const remaining = S.editorTabs.filter((tab) => !targets.has(tab.path));
  S.editorTabs.splice(0, S.editorTabs.length, ...remaining);
  forgetPinnedTabs([...targets]);
  if (!remaining.length) S.activeEditorPath = null;
  else if (!remaining.some((tab) => tab.path === S.activeEditorPath)) {
    S.activeEditorPath = remaining[Math.min(Math.max(activeIndex, 0), remaining.length - 1)].path;
  }
  renderEditor();
}

export function closeEditorTabsUnder(prefix) {
  const closed = [];
  for (const tab of [...S.editorTabs]) {
    if (tab.path === prefix || tab.path.startsWith(`${prefix}/`)) {
      S.editorTabs.splice(S.editorTabs.indexOf(tab), 1);
      closed.push(tab.path);
      if (S.activeEditorPath === tab.path) S.activeEditorPath = null;
    }
  }
  if (closed.length) forgetPinnedTabs(closed);
  if (!S.activeEditorPath) S.activeEditorPath = S.editorTabs.at(-1)?.path ?? null;
  renderEditor();
}

export async function closeAllEditorTabs(force = false) {
  if (!S.editorTabs.length) return;
  if (!force && S.editorTabs.some((tab) => tab.dirty)) {
    const ok = await confirmDialog({
      eyebrow: 'SIN GUARDAR', title: '¿Cerrar sin guardar?', message: 'Hay archivos abiertos con cambios sin guardar.',
      detail: 'Se perderán los cambios no guardados.', confirmText: 'Cerrar todo', cancelText: 'Cancelar', variant: 'warning', iconName: 'alert',
    });
    if (!ok) return;
  }
  for (const tab of S.editorTabs) S.closedEditorTabsHistory.push(tab.path);
  if (S.closedEditorTabsHistory.length > 50) S.closedEditorTabsHistory.splice(0, S.closedEditorTabsHistory.length - 50);
  const closedPaths = S.editorTabs.map((tab) => tab.path);
  S.editorTabs.length = 0;
  S.activeEditorPath = null;
  forgetPinnedTabs(closedPaths);
  renderEditor();
}

export function editorAbsolutePath(path) {
  const workspace = currentWorkspace();
  if (!workspace) return path;
  return `${workspace.replace(/[\\/]+$/, '')}\\${path.replaceAll('/', '\\')}`;
}

export async function copyEditorPath(path) {
  try {
    await navigator.clipboard.writeText(path);
    showNotice('Copiado al portapapeles.');
  } catch { showNotice('No se pudo copiar al portapapeles.', true); }
}

export function showEditorTabContextMenu(event, path) {
  const tab = S.editorTabs.find((item) => item.path === path);
  if (!tab) return;
  event.preventDefault();
  event.stopPropagation();
  const index = S.editorTabs.indexOf(tab);
  const hasUnpinnedOthers = S.editorTabs.some((item) => item.path !== path && !item.pinned);
  const hasUnpinnedRight = S.editorTabs.slice(index + 1).some((item) => !item.pinned);
  const hasUnpinnedSaved = S.editorTabs.some((item) => !item.dirty && !item.pinned);
  const parentDir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  showContextMenu(event.clientX, event.clientY, [
    { label: tab.pinned ? 'Desfijar pestaña' : 'Fijar pestaña', icon: tab.pinned ? 'pin-off' : 'pin', onSelect: () => togglePinEditorTab(path) },
    null,
    { label: 'Cerrar', icon: 'close', onSelect: () => void closeEditorTab(path) },
    hasUnpinnedOthers ? { label: 'Cerrar otros', icon: 'close', onSelect: () => void closeEditorTabs(S.editorTabs.filter((item) => item.path !== path && !item.pinned).map((item) => item.path), { title: '¿Cerrar otros archivos?', message: 'Hay otros archivos abiertos con cambios sin guardar.' }) } : null,
    hasUnpinnedRight ? { label: 'Cerrar a la derecha', icon: 'close', onSelect: () => void closeEditorTabs(S.editorTabs.slice(index + 1).filter((item) => !item.pinned).map((item) => item.path), { title: '¿Cerrar archivos a la derecha?', message: 'Hay archivos a la derecha con cambios sin guardar.' }) } : null,
    hasUnpinnedSaved ? { label: 'Cerrar guardados', icon: 'close', onSelect: () => void closeEditorTabs(S.editorTabs.filter((item) => !item.dirty && !item.pinned).map((item) => item.path), { title: '¿Cerrar archivos guardados?', message: 'Se cerrarán todos los archivos que no tienen cambios sin guardar.' }) } : null,
    { label: 'Cerrar todos los no fijados', icon: 'close', onSelect: () => void closeAllUnpinnedTabs() },
    S.editorTabs.some((item) => item.pinned) ? { label: 'Cerrar todos (incluidos fijados)', icon: 'close', onSelect: () => void closeAllEditorTabs() } : null,
    S.closedEditorTabsHistory.length ? { label: 'Reabrir pestaña cerrada', icon: 'undo', onSelect: () => void reopenLastClosedEditorTab() } : null,
    null,
    { label: 'Revelar en el explorador de archivos', icon: 'folder', onSelect: () => void revealInFileExplorer(path) },
    { label: 'Revelar en vista Explorador', icon: 'tree', onSelect: () => void openFileEditor(path).then(() => openInTree(path)) },
    parentDir ? { label: 'Buscar en carpeta contenedora…', icon: 'search', onSelect: () => searchInDirectory(parentDir) } : null,
    null,
    { label: 'Copiar nombre', icon: 'copy', onSelect: () => void copyEditorPath(tab.name || path.split('/').pop() || path) },
    { label: 'Copiar ruta', icon: 'copy', onSelect: () => void copyEditorPath(editorAbsolutePath(path)) },
    { label: 'Copiar ruta relativa', icon: 'copy', onSelect: () => void copyEditorPath(path) },
    { label: 'Copiar breadcrumbs', icon: 'copy', onSelect: () => void copyEditorPath(path.split('/').join(' > ')) },
    null,
    tab.diff || tab.dirty ? { label: tab.diff ? 'Cerrar diff' : 'Abrir diff', icon: 'diff', onSelect: () => { S.activeEditorPath = path; tab.diff = !tab.diff; renderEditor(); } } : null,
  ]);
}

export async function saveActiveEditor() {
  const tab = editorTab();
  if (!tab || !tab.dirty || tab.binary || tab.truncated) return;
  const save = $('#editor-save');
  if (save) save.disabled = true;
  try {
    await post('/api/workspace/file', { taskId: S.selectedTaskId || null, path: tab.path, content: tab.content });
    tab.original = tab.content;
    tab.dirty = false;
    renderEditorTabs();
    updateEditorStatus();
    showNotice(`Guardado: ${tab.name}`);
    refreshGitIfVisible();
  } catch (error) {
    showNotice(error.message, true);
    updateEditorStatus();
  }
}

/**
 * Re-read open editor files from disk after a background change (a git operation). Only tabs without unsaved
 * edits are refreshed, so nothing the user typed is lost; with `closeMissing`, tabs whose file is gone are closed.
 */

export async function reloadEditorTabs(options = {}) {
  const only = options.paths ? new Set(options.paths.map((value) => String(value).replaceAll('\\', '/'))) : null;
  for (const tab of [...S.editorTabs]) {
    if (tab.dirty || tab.binary) continue;
    if (only && !only.has(tab.path)) continue;
    try {
      const params = new URLSearchParams({ path: tab.path });
      if (S.selectedTaskId) params.set('taskId', S.selectedTaskId);
      const result = await api(`/api/workspace/file?${params.toString()}`);
      const content = result.content || '';
      tab.truncated = result.truncated === true;
      if (content !== tab.content) {
        tab.content = content;
        tab.original = content;
        if (S.activeEditorPath === tab.path) renderEditor();
      }
    } catch (error) {
      if (options.closeMissing && /ENOENT|no such file|not found/i.test(error.message || '')) closeEditorTab(tab.path);
    }
  }
}

/* ---------- git panel ---------- */
