/** Tree mutations (SRP: create/rename/delete/duplicate and context menus only). */
import { S } from './state.js';
import { api, post } from './api.js';
import { closeEditorTabsUnder, openFileEditor, renderEditor } from './editor-view.js';
import { refreshGitIfVisible } from './git-ops.js';
import { updateSearchControls } from './search-view.js';
import { setSidebarView } from './shell.js';
import { expandTreePath, invalidateTreeDir, parentDirOf, refreshTree, setTreeRootCollapsed } from './tree-view.js';
import { showNotice } from './ui.js';
import { confirmDialog, promptDialog } from './confirm.js';
import { $, element, icon } from './dom.js';

export function invalidateWorkspaceViews() {
  S.treeCacheKey = null;
  S.treeDirCache.clear();
  S.treeDirPending.clear();
  S.treeOpenFolders.clear();
  S.treeRootError = '';
  S.gitTreeStatus = null;
  S.gitTreeFetchedAt = 0;
  S.gitState = null;
  S.treeFileCount = { key: '', value: 0, at: 0 };
  S.renderSigs.delete('sidebar-tree');
  S.searchState.results = null;
  S.searchState.expanded.clear();
  S.searchState.token += 1;
}

/* ---------- file management (create / rename / delete) from the tree ---------- */

export async function treeCreate(parentPath, type) {
  const name = await promptDialog({
    eyebrow: 'CREAR', title: type === 'dir' ? 'Nueva carpeta' : 'Nuevo archivo', label: 'Nombre',
    placeholder: type === 'dir' ? 'mi-carpeta' : 'archivo.ts', confirmText: 'Crear',
    iconName: type === 'dir' ? 'folder-plus' : 'file-plus',
    validate: (value) => {
      const clean = value.trim();
      if (!clean) return 'Escribe un nombre.';
      if (/[\\/]/.test(clean) || clean === '.' || clean === '..') return 'El nombre no puede contener separadores.';
      return null;
    },
  });
  const clean = (name || '').trim();
  if (!clean) return;
  const target = parentPath ? `${parentPath}/${clean}` : clean;
  try {
    const entry = await post('/api/workspace/file/create', { taskId: S.selectedTaskId || null, path: target, type });
    if (S.treeRootCollapsed) setTreeRootCollapsed(false);
    invalidateTreeDir(parentPath);
    await expandTreePath(parentPath);
    refreshTree();
    refreshGitIfVisible();
    if (type === 'file') await openFileEditor(entry.path);
  } catch (error) { showNotice(error.message, true); }
}

export async function treeRename(relPath) {
  const currentName = relPath.split('/').pop() || relPath;
  const name = await promptDialog({
    eyebrow: 'RENOMBRAR', title: 'Renombrar', label: 'Nuevo nombre', value: currentName,
    confirmText: 'Renombrar', iconName: 'edit', selectBasename: true,
    validate: (value) => {
      const clean = value.trim();
      if (!clean) return 'Escribe un nombre.';
      if (/[\\/]/.test(clean)) return 'El nombre no puede contener separadores.';
      return null;
    },
  });
  const clean = (name || '').trim();
  if (!clean || clean === currentName) return;
  const parent = parentDirOf(relPath);
  const target = parent ? `${parent}/${clean}` : clean;
  try {
    await post('/api/workspace/file/rename', { taskId: S.selectedTaskId || null, from: relPath, to: target });
    const tab = S.editorTabs.find((item) => item.path === relPath);
    if (tab) {
      const wasActive = S.activeEditorPath === relPath;
      tab.path = target; tab.name = target.split('/').pop() || target;
      if (wasActive) S.activeEditorPath = target;
      renderEditor();
    }
    invalidateTreeDir(parent);
    refreshTree();
    refreshGitIfVisible();
  } catch (error) { showNotice(error.message, true); }
}

export async function treeDelete(relPath) {
  const ok = await confirmDialog({
    eyebrow: 'ELIMINAR', title: '¿Eliminar del proyecto?', message: `Se eliminará «${relPath}».`,
    detail: 'Esta acción no se puede deshacer.', confirmText: 'Eliminar', cancelText: 'Cancelar', variant: 'warning', iconName: 'trash',
  });
  if (!ok) return;
  try {
    await post('/api/workspace/file/delete', { taskId: S.selectedTaskId || null, path: relPath });
    closeEditorTabsUnder(relPath);
    invalidateTreeDir(parentDirOf(relPath));
    refreshTree();
    refreshGitIfVisible();
    showNotice(`Eliminado: ${relPath}`);
  } catch (error) { showNotice(error.message, true); }
}

export function closeContextMenu() { if (S.contextMenuNode) { S.contextMenuNode.remove(); S.contextMenuNode = null; } }

export function showContextMenu(x, y, items) {
  closeContextMenu();
  const menu = element('div', 'context-menu');
  menu.setAttribute('role', 'menu');
  for (const item of items) {
    if (!item) { menu.append(element('div', 'context-menu-sep')); continue; }
    const entry = element('button', `context-menu-item${item.danger ? ' danger' : ''}`);
    entry.type = 'button';
    entry.setAttribute('role', 'menuitem');
    if (item.icon) entry.append(icon(item.icon, 'context-menu-icon'));
    entry.append(element('span', '', item.label));
    if (item.shortcut) entry.append(element('kbd', 'context-menu-shortcut', item.shortcut));
    entry.addEventListener('click', () => { closeContextMenu(); item.onSelect(); });
    menu.append(entry);
  }
  document.body.append(menu);
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`;
  S.contextMenuNode = menu;
}

export async function revealInFileExplorer(relPath) {
  try {
    await post('/api/workspace/reveal', { taskId: S.selectedTaskId || null, path: relPath || '' });
    showNotice('Revelado en el explorador de archivos.');
  } catch (error) { showNotice(error.message, true); }
}

export function searchInDirectory(dirPath) {
  S.userManuallyChangedSidebarView = true;
  setSidebarView('search');
  S.searchState.include = `${dirPath}/**`;
  S.searchState.detailsVisible = true;
  updateSearchControls();
  const queryInput = $('#search-query');
  if (queryInput) { queryInput.focus(); queryInput.select(); }
}

export async function treeDuplicate(filePath) {
  const parts = filePath.split('/');
  const oldName = parts.pop() || filePath;
  const parent = parts.join('/');
  const dotIndex = oldName.lastIndexOf('.');
  const base = dotIndex > 0 ? oldName.slice(0, dotIndex) : oldName;
  const ext = dotIndex > 0 ? oldName.slice(dotIndex) : '';
  const newName = `${base} copy${ext}`;
  const promptName = await promptDialog({
    eyebrow: 'DUPLICAR',
    title: 'Duplicar archivo',
    label: 'Nombre de la copia',
    value: newName,
    confirmText: 'Duplicar',
    iconName: 'copy',
    validate: (val) => val.trim() && val.trim() !== oldName ? null : 'Escribe un nombre diferente.',
  });
  if (!promptName?.trim()) return;
  const destPath = parent ? `${parent}/${promptName.trim()}` : promptName.trim();
  try {
    const file = await api(`/api/workspace/file?path=${encodeURIComponent(filePath)}`);
    await post('/api/workspace/file', { taskId: S.selectedTaskId || null, path: destPath, content: file.content || '' });
    refreshTree();
    await openFileEditor(destPath);
    showNotice(`Archivo duplicado: ${promptName.trim()}`);
  } catch (error) { showNotice(error.message, true); }
}
