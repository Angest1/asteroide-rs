/** Read-only workspace helpers (SRP: cache invalidation, context menu, and directory search). */
import { S } from './state.js';
import { updateSearchControls } from './search-view.js';
import { setSidebarView } from './shell.js';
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

export function closeContextMenu() {
  if (S.contextMenuNode) {
    S.contextMenuNode.remove();
    S.contextMenuNode = null;
  }
}

export function showContextMenu(x, y, items) {
  closeContextMenu();
  const visible = items.filter((it) => it !== undefined);
  const menu = element('div', 'context-menu');
  menu.setAttribute('role', 'menu');
  for (const item of visible) {
    if (!item) {
      menu.append(element('div', 'context-menu-sep'));
      continue;
    }
    const entry = element('button', `context-menu-item${item.danger ? ' danger' : ''}`);
    entry.type = 'button';
    entry.setAttribute('role', 'menuitem');
    if (item.icon) entry.append(icon(item.icon, 'context-menu-icon'));
    entry.append(element('span', '', item.label));
    if (item.shortcut) entry.append(element('kbd', 'context-menu-shortcut', item.shortcut));
    entry.addEventListener('click', () => {
      closeContextMenu();
      item.onSelect();
    });
    menu.append(entry);
  }
  document.body.append(menu);
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`;
  S.contextMenuNode = menu;
}

export function searchInDirectory(dirPath) {
  setSidebarView('search', true);
  S.searchState.include = dirPath ? `${dirPath}/**` : '';
  S.searchState.detailsVisible = true;
  updateSearchControls();
  const queryInput = $('#search-query');
  if (queryInput) {
    queryInput.focus();
    queryInput.select();
  }
}
