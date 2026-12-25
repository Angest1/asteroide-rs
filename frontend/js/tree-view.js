/** Workspace tree panel (SRP: file tree rendering and refresh only). */
import { S } from './state.js';
import { api } from './api.js';
import { currentWorkspace } from './composer.js';
import { updateTreeSelection } from './editor-view.js';
import { gitStatusKind, gitTaskId, renderGitPanel } from './git-panel.js';
import { scheduleSearch } from './search-view.js';
import { diffPredominant, fileStatusClass } from './diff-viewer.js';
import { $, button, element, icon, safeStorage } from './dom.js';
import { statusClass, workspaceLabel } from './format.js';

export function setTreeRootCollapsed(collapsed) {
  S.treeRootCollapsed = Boolean(collapsed);
  safeStorage('set', 'swe.tree.root.collapsed', S.treeRootCollapsed ? '1' : '0');
  updateTreeRootCollapseUI();
}

export function updateTreeRootCollapseUI() {
  const treeEl = $('#sidebar-tree');
  const toggleBtn = $('#sidebar-tree-toggle');
  if (treeEl) {
    treeEl.classList.toggle('tree-root-collapsed', S.treeRootCollapsed);
  }
  if (toggleBtn) {
    toggleBtn.setAttribute('aria-expanded', String(!S.treeRootCollapsed));
    const title = $('#sidebar-tree-title')?.textContent || 'Proyecto';
    toggleBtn.title = `${title} · ${S.treeRootCollapsed ? 'Click para expandir' : 'Click para colapsar'}`;
  }
}

/** Workspace-relative changed paths keyed in forward-slash form to match the tree entries returned by the server. */

export function changedFileMap() {
  const map = new Map();
  for (const file of S.taskChanges.files || []) map.set(String(file.path || '').replaceAll('\\', '/'), file);
  return map;
}

export function workspaceGitFileMap() {
  return new Map((S.gitTreeStatus?.files || []).map((file) => [
    String(file.path || '').replaceAll('\\', '/'),
    file,
  ]));
}

/** Identity of the tree's backing workspace, so switching task or project resets the lazy cache. */

export function sidebarTreeKey() {
  return S.selectedTaskId || `workspace:${currentWorkspace()}`;
}

// Project file total for the tree counter; cached per workspace key and refreshed at most every 5s.

export async function loadTreeFileCount(key) {
  if (S.treeFileCountLoading) return;
  S.treeFileCountLoading = true;
  try {
    const params = new URLSearchParams();
    const taskId = S.selectedTaskId;
    if (taskId) params.set('taskId', taskId);
    const result = await api(`/api/workspace/tree/count${params.size ? `?${params.toString()}` : ''}`);
    S.treeFileCount = { key, value: Number(result.count) || 0, at: Date.now() };
    if (S.sidebarView === 'tree' && !S.treeShowChangedOnly && sidebarTreeKey() === key) {
      const count = $('#sidebar-tree-count');
      if (count) { count.textContent = String(S.treeFileCount.value); count.classList.remove('hidden'); }
    }
  } catch { /* keep whatever the counter already shows */ }
  finally { S.treeFileCountLoading = false; }
}

export function loadTreeDirectory(dirPath) {
  const key = dirPath || '';
  const cached = S.treeDirCache.get(key);
  if (cached) return Promise.resolve(cached);
  const pending = S.treeDirPending.get(key);
  if (pending) return pending;
  const params = new URLSearchParams();
  const taskId = S.selectedTaskId;
  if (taskId) params.set('taskId', taskId);
  if (key) params.set('path', key);
  const promise = api(`/api/workspace/tree${params.size ? `?${params.toString()}` : ''}`)
    .then((result) => {
      const value = { entries: result.entries || [], truncated: result.truncated === true };
      S.treeDirCache.set(key, value);
      return value;
    })
    .finally(() => { S.treeDirPending.delete(key); });
  S.treeDirPending.set(key, promise);
  return promise;
}

/**
 * Tracks which list keys were visible on the previous render so only genuinely new rows get the
 * `.list-enter` entrance (and never replay on every live refresh, which would flicker). `begin(all)`
 * forces the whole list to animate, used when a view is opened or the project changes.
 */

export function createListAnimator() {
  let known = new Set();
  let ctx = null;
  return {
    begin(all) { ctx = { previous: all ? new Set() : known, next: new Set(), index: 0 }; },
    end() { if (ctx) { known = ctx.next; ctx = null; } },
    row(node, key) {
      if (!ctx) return;
      ctx.next.add(key);
      if (ctx.previous.has(key)) return;
      node.classList.add('list-enter');
      node.style.setProperty('--i', String(Math.min(ctx.index, 20)));
      ctx.index += 1;
    },
  };
}

export function fileStatsNode(file) {
  const stats = element('span', 'tree-file-stats');
  const additions = file.additions || 0;
  const deletions = file.deletions || 0;
  if (additions > 0) stats.append(element('span', 'stat-add', `+${additions}`));
  if (deletions > 0) stats.append(element('span', 'stat-del', `-${deletions}`));
  if (!additions && !deletions) stats.append(element('span', 'stat-neutral', '0'));
  return stats;
}

export function fileIconClass(name) {
  const base = String(name || '').toLowerCase();
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'file-icon-docker';
  if (base === 'package.json' || base === 'package-lock.json') return 'file-icon-package';
  if (base === '.env' || base.startsWith('.env.')) return 'file-icon-env';
  const ext = base.includes('.') ? base.split('.').pop() : '';
  const groups = {
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
    ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
    json: 'json', jsonc: 'json',
    html: 'html', htm: 'html', xml: 'html', svg: 'html',
    css: 'css', scss: 'css', less: 'css',
    md: 'markdown', markdown: 'markdown',
    py: 'python', yml: 'yaml', yaml: 'yaml',
    sh: 'shell', bash: 'shell', zsh: 'shell',
    go: 'go', rs: 'rust', java: 'java', cs: 'csharp',
    sql: 'sql', rb: 'ruby', php: 'php', c: 'c', h: 'c',
    cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp',
  };
  return groups[ext] ? `file-icon-${groups[ext]}` : 'file-icon-default';
}

export function setiFileIcon(name) {
  const icon = element('span', `tree-file-icon seti-file-icon ${fileIconClass(name)}`);
  icon.setAttribute('aria-hidden', 'true');
  return icon;
}

export function workspaceFileStatusClass(path) {
  const info = workspaceGitFileMap().get(String(path || '').replaceAll('\\', '/'));
  return info ? gitStatusKind(info) : '';
}

export function treeFileRow(entry, changed) {
  const file = changed.get(entry.path);
  const gitFile = workspaceGitFileMap().get(entry.path);
  const wrapper = element('div', 'tree-file-row');
  wrapper.dataset.path = entry.path;
  const statusClass = gitFile ? gitStatusKind(gitFile) : fileStatusClass(file);
  const row = element('button', `tree-file ${fileIconClass(entry.name)}${file || gitFile ? ` ${file ? diffPredominant(file) : ''} ${statusClass}` : ' tree-file-unchanged'}`);
  row.type = 'button';
  row.dataset.action = 'open-file';
  row.dataset.path = entry.path;
  row.title = gitFile ? `${entry.path} · ${gitFile.untracked ? '?' : `${gitFile.index}${gitFile.worktree}`}` : file ? `${entry.path} · ${file.status}` : entry.path;
  row.append(setiFileIcon(entry.name), element('span', 'tree-file-name', entry.name));
  if (file) row.append(fileStatsNode(file));
  wrapper.append(row);
  if (file) {
    const diff = element('button', 'tree-diff-btn');
    diff.type = 'button';
    diff.dataset.action = 'open-changes-file';
    diff.dataset.path = file.path;
    diff.title = 'Ver diff';
    diff.setAttribute('aria-label', `Ver diff de ${entry.name}`);
    diff.append(icon('diff'));
    wrapper.append(diff);
  }
  S.treeListAnimator.row(wrapper, entry.path);
  return wrapper;
}

export function setFolderCount(details, count) {
  const badge = details.querySelector(':scope > .tree-folder-summary .tree-folder-count');
  if (badge) badge.textContent = count > 0 ? String(count) : '';
}

export function onFolderToggle(details, entry, childWrap) {
  if (details.dataset.programmatic) { delete details.dataset.programmatic; return; }
  if (!details.open) { S.treeOpenFolders.delete(entry.path); return; }
  S.treeOpenFolders.add(entry.path);
  if (S.treeDirCache.has(entry.path)) return;
  childWrap.replaceChildren(element('p', 'sidebar-tree-empty', 'Cargando…'));
  void loadTreeDirectory(entry.path).then((dir) => {
    if (!childWrap.isConnected) return;
    S.treeListAnimator.begin(false);
    childWrap.replaceChildren();
    if (dir.entries.length) childWrap.append(buildTreeEntries(entry.path));
    else childWrap.append(element('p', 'sidebar-tree-empty', 'Carpeta vacía.'));
    S.treeListAnimator.end();
    setFolderCount(details, dir.entries.length);
  }).catch(() => {
    if (childWrap.isConnected) childWrap.replaceChildren(element('p', 'sidebar-tree-empty', 'No se pudo leer la carpeta.'));
  });
}

/**
 * Collapse a chain of single-child folders into one row ("src/components/ui"), like modern IDEs, so deeply nested
 * files keep a shallow, readable indent. Only merges folders whose (already loaded) listing has one child dir.
 */

export function compactFolder(entry) {
  let name = entry.name;
  let leaf = entry;
  let cache = S.treeDirCache.get(entry.path);
  let guard = 0;
  while (cache && cache.entries.length === 1 && cache.entries[0].type === 'dir' && guard++ < 50) {
    leaf = cache.entries[0];
    name = `${name}/${leaf.name}`;
    cache = S.treeDirCache.get(leaf.path);
  }
  return { name, leaf, cache };
}

export function buildTreeEntries(dirPath) {
  const wrap = element('div', 'tree-node');
  const cache = S.treeDirCache.get(dirPath || '');
  if (!cache) return wrap;
  const changed = changedFileMap();
  for (const entry of cache.entries) {
    if (entry.type !== 'dir') { wrap.append(treeFileRow(entry, changed)); continue; }
    const { name, leaf, cache: leafCache } = compactFolder(entry);
    const details = element('details', 'tree-folder');
    details.dataset.dirPath = leaf.path;
    const open = S.treeOpenFolders.has(leaf.path);
    if (open) { details.dataset.programmatic = '1'; details.open = true; }
    const summary = element('summary', 'tree-folder-summary');
    const isWindows = navigator.platform?.includes('Win') || navigator.userAgent?.includes('Windows');
    const displayName = isWindows ? name.replaceAll('/', '\\') : name;
    summary.title = leaf.path;
    summary.append(icon('folder', 'tree-folder-icon'), element('span', 'tree-folder-name', displayName), element('span', 'tree-folder-count', ''));
    const childWrap = buildTreeEntries(leaf.path);
    if (open && leafCache) setFolderCount(details, leafCache.entries.length);
    details.append(summary, childWrap);
    details.addEventListener('toggle', () => onFolderToggle(details, leaf, childWrap));
    S.treeListAnimator.row(details, `dir:${leaf.path}`);
    wrap.append(details);
  }
  if (cache.truncated) wrap.append(element('p', 'sidebar-tree-empty', 'Se muestran solo los primeros elementos de esta carpeta.'));
  return wrap;
}

export function countChangedFiles(node) {
  let total = node.files.length;
  for (const child of node.dirs.values()) total += countChangedFiles(child);
  return total;
}

// Global working-tree changes (git status), cached briefly so the filtered tree does not shell out on every render.

export async function loadGitTreeStatus(force = false) {
  if (!force && S.gitTreeStatus && Date.now() - S.gitTreeFetchedAt < 2500) return S.gitTreeStatus;
  const taskId = gitTaskId();
  const params = taskId ? `?taskId=${encodeURIComponent(taskId)}` : '';
  S.gitTreeStatus = await api(`/api/workspace/git/status${params}`);
  S.gitTreeFetchedAt = Date.now();
  return S.gitTreeStatus;
}

/** One row for a globally changed file: shows the git status letter instead of line stats. */

export function gitTreeFileRow(entry, map) {
  const info = map.get(entry.path);
  const wrapper = element('div', 'tree-file-row');
  wrapper.dataset.path = entry.path;
  const row = element('button', `tree-file ${fileIconClass(entry.name)} ${info ? gitStatusKind(info) : ''}`.trim());
  row.type = 'button';
  row.dataset.action = 'open-file';
  row.dataset.path = entry.path;
  row.title = entry.path;
  row.append(setiFileIcon(entry.name), element('span', 'tree-file-name', entry.name));
  if (info) {
    const raw = info.untracked ? '?' : (info.index !== ' ' && info.index !== '?' ? info.index : info.worktree);
    row.append(element('span', `tree-file-gitcode ${gitStatusKind(info)}`, raw.trim() || '•'));
  }
  wrapper.append(row);
  S.treeListAnimator.row(wrapper, entry.path);
  return wrapper;
}

export function gitTreeNode(node, map, prefix = '') {
  const wrap = element('div', 'tree-node');
  for (const dirName of [...node.dirs.keys()].sort((left, right) => left.localeCompare(right))) {
    let label = dirName;
    let fullPath = prefix ? `${prefix}/${dirName}` : dirName;
    let child = node.dirs.get(dirName);
    let guard = 0;
    // Compact single-child chains so the changed-files tree stays shallow.
    while (child.files.length === 0 && child.dirs.size === 1 && guard++ < 50) {
      const only = [...child.dirs.keys()][0];
      child = child.dirs.get(only);
      label = `${label}/${only}`;
      fullPath = `${fullPath}/${only}`;
    }
    const details = element('details', 'tree-folder');
    details.open = true;
    const summary = element('summary', 'tree-folder-summary');
    summary.append(icon('folder', 'tree-folder-icon'), element('span', 'tree-folder-name', label), element('span', 'tree-folder-count', String(countChangedFiles(child))));
    details.append(summary, gitTreeNode(child, map, fullPath));
    S.treeListAnimator.row(details, `gdir:${fullPath}`);
    wrap.append(details);
  }
  for (const item of [...node.files].sort((left, right) => left.name.localeCompare(right.name))) {
    wrap.append(gitTreeFileRow(item, map));
  }
  return wrap;
}

export function buildGitTree(map) {
  const root = { dirs: new Map(), files: [] };
  for (const rawPath of map.keys()) {
    const relative = String(rawPath).replaceAll('\\', '/').replace(/^\/+/, '');
    const parts = relative.split('/').filter(Boolean);
    const name = parts.pop() || relative;
    let node = root;
    for (const part of parts) {
      let child = node.dirs.get(part);
      if (!child) { child = { dirs: new Map(), files: [] }; node.dirs.set(part, child); }
      node = child;
    }
    node.files.push({ name, path: relative });
  }
  return gitTreeNode(root, map);
}

export async function renderSidebarTree(animateAll = false) {
  if (S.sidebarView !== 'tree') return;
  const body = $('#sidebar-tree-body');
  if (!body) return;
  const key = sidebarTreeKey();
  if (key !== S.treeCacheKey) { S.treeDirCache.clear(); S.treeOpenFolders.clear(); S.treeCacheKey = key; S.treeRootError = ''; }
  const title = $('#sidebar-tree-title');
  const count = $('#sidebar-tree-count');
  if (title) {
    // Always reflect the active project (its name, not the conversation), with the full path as tooltip.
    const workspace = currentWorkspace();
    title.textContent = workspaceLabel(workspace) || 'Proyecto';
    title.title = workspace || 'Proyecto';
  }
  updateTreeRootCollapseUI();

  // Changed-only view: the global working-tree status (all modified/untracked files), not just this task's.
  if (S.treeShowChangedOnly) {
    const token = ++S.treeRenderToken;
    // Stale-while-revalidate: while an agent streams file changes this view
    // re-renders constantly. Clearing the list on every pass flashed
    // "Leyendo cambios…" nonstop; keep the previous list until fresh data lands.
    if (!S.gitTreeStatus || !body.hasChildNodes()) {
      body.replaceChildren(element('p', 'sidebar-tree-empty', 'Leyendo cambios…'));
    }
    try {
      const status = await loadGitTreeStatus();
      if (token !== S.treeRenderToken) return;
      const scrollTop = body.scrollTop;
      S.treeListAnimator.begin(animateAll);
      body.replaceChildren();
      if (!status.isRepo) { body.append(element('p', 'sidebar-tree-empty', 'Este proyecto no es un repositorio Git.')); S.treeListAnimator.end(); return; }
      const files = status.files || [];
      if (count) { count.textContent = String(files.length); count.classList.toggle('hidden', files.length === 0); }
      if (!files.length) { body.append(element('p', 'sidebar-tree-empty', 'Sin cambios en el proyecto.')); S.treeListAnimator.end(); return; }
      const map = new Map(files.map((file) => [String(file.path).replaceAll('\\', '/'), file]));
      body.append(buildGitTree(map));
      S.treeListAnimator.end();
      body.scrollTop = scrollTop;
      updateTreeSelection();
    } catch (error) {
      if (token !== S.treeRenderToken) return;
      body.replaceChildren(element('p', 'sidebar-tree-empty', error.message || 'No se pudo leer el estado de Git.'));
    }
    return;
  }

  const token = ++S.treeRenderToken;
  if (!S.treeDirCache.has('')) {
    body.replaceChildren(element('p', 'sidebar-tree-empty', 'Cargando árbol del proyecto…'));
    // `loadTreeDirectory` dedupes concurrent loads, so every caller can safely await the same promise.
    // Bailing out early (as before) let a second caller reach the "could not load" branch while the first
    // load was still in flight, leaving the tree stuck empty after a reload.
    try { await loadTreeDirectory(''); }
    catch (error) { S.treeRootError = error.message || 'No se pudo leer la carpeta.'; }
    if (token !== S.treeRenderToken) return;
  }
  if (!S.treeDirCache.has('')) { body.replaceChildren(element('p', 'sidebar-tree-empty', S.treeRootError || 'No se pudo cargar el árbol del proyecto.')); return; }
  try { await loadGitTreeStatus(); } catch { S.gitTreeStatus = null; }
  // The counter shows the project's file total here; in the changed-only view it shows the changed total.
  if (count) {
    count.classList.remove('hidden');
    count.textContent = S.treeFileCount.key === key ? String(S.treeFileCount.value) : '';
  }
  if (S.treeFileCount.key !== key || Date.now() - S.treeFileCount.at > 5000) void loadTreeFileCount(key);
  const scrollTop = body.scrollTop;
  S.treeListAnimator.begin(animateAll);
  body.replaceChildren(buildTreeEntries(''));
  S.treeListAnimator.end();
  body.scrollTop = scrollTop;
  updateTreeSelection();
}

export function sidebarTreeSignature() {
  if (S.sidebarView !== 'tree') return 'closed';
  const files = (S.taskChanges.files || []).map((file) => `${file.path}:${file.additions}:${file.deletions}:${file.status}:${file.agentId || ''}`).join('|');
  return `${sidebarTreeKey()}|${S.treeShowChangedOnly ? 'changed' : 'all'}|${files}`;
}

export function setTreeChangedOnly(next) {
  S.treeShowChangedOnly = !!next;
  const button = $('#sidebar-tree-filter');
  if (button) {
    button.classList.toggle('active', S.treeShowChangedOnly);
    button.setAttribute('aria-pressed', String(S.treeShowChangedOnly));
    button.title = S.treeShowChangedOnly ? 'Mostrar todo el proyecto' : 'Mostrar solo archivos modificados';
    button.setAttribute('aria-label', button.title);
  }
  S.renderSigs.delete('sidebar-tree');
  void renderSidebarTree(true);
}

export function collapseTreeFolders() {
  S.treeOpenFolders.clear();
  S.renderSigs.delete('sidebar-tree');
  void renderSidebarTree(true);
}

export function invalidateTreeDir(dirPath) { const key = dirPath || ''; S.treeDirCache.delete(key); S.treeDirPending.delete(key); }

export function refreshTree() { S.renderSigs.delete('sidebar-tree'); void renderSidebarTree(); }
/**
 * Drop every cached directory listing (keeping the expanded folders) and re-read them from disk, then
 * rebuild the tree animating the whole list. Used when the file view is opened, so switching to it never
 * shows stale entries and the freshly loaded rows play their entrance.
 */

export async function refreshTreeNow() {
  const dirs = ['', ...S.treeOpenFolders];
  S.treeDirCache.clear();
  S.treeDirPending.clear();
  S.treeRootError = '';
  S.gitTreeStatus = null;
  S.gitTreeFetchedAt = 0;
  S.treeFileCount = { key: '', value: 0, at: 0 };
  if (!S.treeShowChangedOnly) await Promise.all(dirs.map((dir) => loadTreeDirectory(dir).catch(() => null)));
  S.renderSigs.delete('sidebar-tree');
  await renderSidebarTree(true);
}

export function parentDirOf(relPath) { const slash = relPath.lastIndexOf('/'); return slash >= 0 ? relPath.slice(0, slash) : ''; }

/**
 * Live refresh while a task's files change on disk. Watcher bursts are bundled into one debounced update:
 * the listings of every ancestor of a changed file (plus the root) are dropped and re-read, then the file
 * tree and the Git panel (when visible) re-render. Re-reading the ancestors keeps already-expanded folders
 * populated instead of leaving them empty after a cache reset.
 */

export function scheduleLiveRefresh(paths) {
  S.liveRefreshDirs.add('');
  for (const raw of paths || []) {
    const clean = String(raw || '').replaceAll('\\', '/').replace(/^\/+/, '');
    if (!clean) continue;
    const parts = clean.split('/');
    parts.pop();
    let acc = '';
    for (const part of parts) { acc = acc ? `${acc}/${part}` : part; S.liveRefreshDirs.add(acc); }
  }
  if (S.liveRefreshTimer) return;
  S.liveRefreshTimer = setTimeout(() => { S.liveRefreshTimer = null; void runLiveRefresh(); }, 400);
}

export async function runLiveRefresh() {
  if (S.liveRefreshRunning) return;
  S.liveRefreshRunning = true;
  try {
    const dirs = [...S.liveRefreshDirs];
    S.liveRefreshDirs.clear();
    if (S.sidebarView === 'tree' && !S.treeShowChangedOnly) {
      await Promise.all(dirs.map((dir) => { invalidateTreeDir(dir); return loadTreeDirectory(dir).catch(() => null); }));
      refreshTree();
      return;
    }
    for (const dir of dirs) invalidateTreeDir(dir);
    if (S.sidebarView === 'git') { await renderGitPanel(true); return; }
    if (S.sidebarView === 'tree' && S.treeShowChangedOnly) {
      // Warm the status cache first so the re-render below swaps lists
      // without flashing the "Leyendo cambios…" placeholder.
      try { await loadGitTreeStatus(true); } catch { /* keep last known status */ }
      refreshTree();
    }
    // Keep an open search view current as the agent edits files.
    if (S.sidebarView === 'search' && S.searchState.query.trim()) scheduleSearch(320);
  } finally {
    S.liveRefreshRunning = false;
  }
  // A burst that landed mid-refresh coalesces into one follow-up pass.
  if (S.liveRefreshDirs.size) void runLiveRefresh();
}

/** Ensure a folder and every ancestor are expanded and cached, matching compact folder chains like VS Code. */

export async function expandTreePath(dirPath) {
  const target = String(dirPath || '').replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
  if (!target) return;

  let current = '';
  let guard = 0;
  while (current !== target && guard++ < 30) {
    if (!S.treeDirCache.has(current)) {
      try { await loadTreeDirectory(current); } catch { break; }
    }
    const cached = S.treeDirCache.get(current);
    if (!cached) break;

    // Find the child directory entry that matches or is a prefix of target
    const remaining = current ? target.slice(current.length + 1) : target;
    const matching = cached.entries.find((e) => {
      if (e.type !== 'dir') return false;
      const rel = current ? e.path.slice(current.length + 1) : e.path;
      return remaining === rel || remaining.startsWith(rel + '/');
    });

    if (!matching) {
      const nextSlash = remaining.indexOf('/');
      const nextSegment = nextSlash >= 0 ? remaining.slice(0, nextSlash) : remaining;
      const fallbackPath = current ? `${current}/${nextSegment}` : nextSegment;
      S.treeOpenFolders.add(fallbackPath);
      current = fallbackPath;
      continue;
    }

    S.treeOpenFolders.add(matching.path);
    current = matching.path;
  }

  S.treeOpenFolders.add(target);
  if (!S.treeDirCache.has(target)) {
    try { await loadTreeDirectory(target); } catch { /* ignore */ }
  }
}

/** Drop every per-workspace cache so the tree and git panel rebuild for the newly active project. */
