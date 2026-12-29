/** Strictly read-only workspace file tree explorer. */
import { S, currentWorkspace } from './state.js';
import { api } from './api.js';
import { updateTreeSelection } from './editor-view.js';
import { gitStatusKind } from './git-panel.js';
import { diffPredominant, fileStatusClass } from './diff-viewer.js';
import { $, element, icon, safeStorage } from './dom.js';
import { workspaceLabel } from './format.js';
import { t } from './i18n.js';

export function setTreeRootCollapsed(collapsed) {
  S.treeRootCollapsed = Boolean(collapsed);
  safeStorage('set', 'swe.tree.root.collapsed', S.treeRootCollapsed ? '1' : '0');
  updateTreeRootCollapseUI();
}

export function updateTreeRootCollapseUI() {
  const treeEl = $('#sidebar-tree');
  const toggleBtn = $('#sidebar-tree-toggle');
  if (treeEl) treeEl.classList.toggle('tree-root-collapsed', S.treeRootCollapsed);
  if (toggleBtn) {
    toggleBtn.setAttribute('aria-expanded', String(!S.treeRootCollapsed));
    const title = $('#sidebar-tree-title')?.textContent || t('inspector.project');
    toggleBtn.title = title;
  }
}

export function changedFileMap() {
  const map = new Map();
  for (const file of S.workspaceChanges?.files || []) {
    map.set(String(file.path || '').replaceAll('\\', '/'), file);
  }
  return map;
}

export function workspaceGitFileMap() {
  return new Map((S.gitTreeStatus?.files || []).map((file) => [
    String(file.path || '').replaceAll('\\', '/'),
    file,
  ]));
}

export function sidebarTreeKey() {
  return `workspace:${currentWorkspace()}`;
}

export async function loadTreeFileCount(key) {
  if (S.treeFileCountLoading) return;
  S.treeFileCountLoading = true;
  try {
    const result = await api('/api/workspace/tree/count');
    S.treeFileCount = { key, value: Number(result.count) || 0, at: Date.now() };
    if (S.sidebarView === 'tree' && !S.treeShowChangedOnly && sidebarTreeKey() === key) {
      const count = $('#sidebar-tree-count');
      if (count) {
        count.textContent = String(S.treeFileCount.value);
        count.classList.remove('hidden');
      }
    }
  } catch { /* keep current count */ }
  finally { S.treeFileCountLoading = false; }
}

export function loadTreeDirectory(dirPath) {
  const key = dirPath || '';
  const cached = S.treeDirCache.get(key);
  if (cached) return Promise.resolve(cached);
  const pending = S.treeDirPending.get(key);
  if (pending) return pending;
  const params = key ? `?path=${encodeURIComponent(key)}` : '';
  const promise = api(`/api/workspace/tree${params}`)
    .then((result) => {
      const value = { entries: result.entries || [], truncated: result.truncated === true };
      S.treeDirCache.set(key, value);
      return value;
    })
    .finally(() => { S.treeDirPending.delete(key); });
  S.treeDirPending.set(key, promise);
  return promise;
}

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
  const el = element('span', `tree-file-icon seti-file-icon ${fileIconClass(name)}`);
  el.setAttribute('aria-hidden', 'true');
  return el;
}

export function workspaceFileStatusClass(path) {
  const info = workspaceGitFileMap().get(String(path || '').replaceAll('\\', '/'));
  return info ? gitStatusKind(info) : '';
}

function treeFileRow(entry, changed) {
  const file = changed.get(entry.path);
  const gitFile = workspaceGitFileMap().get(entry.path);
  const wrapper = element('div', 'tree-file-row');
  wrapper.dataset.path = entry.path;
  const stCls = gitFile ? gitStatusKind(gitFile) : fileStatusClass(file);
  const row = element('button', `tree-file ${fileIconClass(entry.name)}${file || gitFile ? ` ${file ? diffPredominant(file) : ''} ${stCls}` : ' tree-file-unchanged'}`);
  row.type = 'button';
  row.dataset.action = 'open-file';
  row.dataset.path = entry.path;
  row.title = entry.path;
  row.append(setiFileIcon(entry.name), element('span', 'tree-file-name', entry.name));
  if (file) row.append(fileStatsNode(file));
  wrapper.append(row);
  S.treeListAnimator?.row(wrapper, entry.path);
  return wrapper;
}

function setFolderCount(details, count) {
  const badge = details.querySelector(':scope > .tree-folder-summary .tree-folder-count');
  if (badge) badge.textContent = count > 0 ? String(count) : '';
}

function onFolderToggle(details, entry, childWrap) {
  if (details.dataset.programmatic) { delete details.dataset.programmatic; return; }
  if (!details.open) { S.treeOpenFolders.delete(entry.path); return; }
  S.treeOpenFolders.add(entry.path);
  if (S.treeDirCache.has(entry.path)) return;
  childWrap.replaceChildren(element('p', 'sidebar-tree-empty', t('common.loading')));
  void loadTreeDirectory(entry.path).then((dir) => {
    if (!childWrap.isConnected) return;
    S.treeListAnimator?.begin(false);
    childWrap.replaceChildren();
    if (dir.entries.length) childWrap.append(buildTreeEntries(entry.path));
    else childWrap.append(element('p', 'sidebar-tree-empty', t('inspector.emptyFolder')));
    S.treeListAnimator?.end();
    setFolderCount(details, dir.entries.length);
  }).catch(() => {
    if (childWrap.isConnected) childWrap.replaceChildren(element('p', 'sidebar-tree-empty', t('inspector.folderReadError')));
  });
}

function compactFolder(entry) {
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

function buildTreeEntries(dirPath) {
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
    summary.title = leaf.path;
    summary.append(icon('folder', 'tree-folder-icon'), element('span', 'tree-folder-name', name), element('span', 'tree-folder-count', ''));
    const childWrap = buildTreeEntries(leaf.path);
    if (open && leafCache) setFolderCount(details, leafCache.entries.length);
    details.append(summary, childWrap);
    details.addEventListener('toggle', () => onFolderToggle(details, leaf, childWrap));
    S.treeListAnimator?.row(details, `dir:${leaf.path}`);
    wrap.append(details);
  }
  return wrap;
}

export async function loadGitTreeStatus(force = false) {
  if (!force && S.gitTreeStatus && Date.now() - S.gitTreeFetchedAt < 2500) return S.gitTreeStatus;
  S.gitTreeStatus = await api('/api/workspace/git/status');
  S.gitTreeFetchedAt = Date.now();
  return S.gitTreeStatus;
}

function buildGitTree(map) {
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
  const renderNode = (node) => {
    const wrap = element('div', 'tree-node');
    for (const [dirName, child] of [...node.dirs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const details = element('details', 'tree-folder');
      details.open = true;
      const summary = element('summary', 'tree-folder-summary');
      summary.append(icon('folder', 'tree-folder-icon'), element('span', 'tree-folder-name', dirName));
      details.append(summary, renderNode(child));
      wrap.append(details);
    }
    for (const item of [...node.files].sort((a, b) => a.name.localeCompare(b.name))) {
      const info = map.get(item.path);
      const wrapper = element('div', 'tree-file-row');
      wrapper.dataset.path = item.path;
      const row = element('button', `tree-file ${fileIconClass(item.name)} ${info ? gitStatusKind(info) : ''}`.trim());
      row.type = 'button';
      row.dataset.action = 'open-file';
      row.dataset.path = item.path;
      row.title = item.path;
      row.append(setiFileIcon(item.name), element('span', 'tree-file-name', item.name));
      if (info) {
        const raw = info.untracked ? '?' : (info.index !== ' ' && info.index !== '?' ? info.index : info.worktree);
        row.append(element('span', `tree-file-gitcode ${gitStatusKind(info)}`, raw.trim() || '•'));
      }
      wrapper.append(row);
      wrap.append(wrapper);
    }
    return wrap;
  };
  return renderNode(root);
}

let refreshInFlight = null;
let onSelectProjectHandler = null;

export function setProjectSelectHandler(fn) {
  onSelectProjectHandler = fn;
}

/** Renders the quick-switch list of projects currently being worked on inside the Explorer sidebar. */
export function renderActiveProjectsList() {
  const host = $('#sidebar-projects');
  if (!host) return;
  const byNorm = new Map();
  const add = (rawPath, activeDelta = 0, lastMs = 0) => {
    const clean = String(rawPath || '').trim().replace(/^\\\\\?\\/, '').replace(/[\\/]+$/, '');
    if (!clean) return;
    const key = clean.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
    const prev = byNorm.get(key) || { path: clean, activeCount: 0, lastMs: 0 };
    prev.activeCount += activeDelta;
    if (lastMs > prev.lastMs) prev.lastMs = lastMs;
    byNorm.set(key, prev);
  };

  for (const s of S.radarSnapshot?.sessions || []) {
    if (s.workspacePath) add(s.workspacePath, s.active ? 1 : 0, s.lastActivityMs || 0);
  }
  for (const p of S.detectedWorkspaces || []) add(p, 0, 0);
  if (S.workspacePath) add(S.workspacePath, 0, 0);

  const items = [...byNorm.values()].sort((a, b) =>
    (b.activeCount - a.activeCount)
    || (b.lastMs - a.lastMs)
    || workspaceLabel(a.path).localeCompare(workspaceLabel(b.path)),
  );

  if (items.length <= 1) {
    host.classList.add('hidden');
    host.replaceChildren();
    return;
  }

  const curKey = String(currentWorkspace() || '').trim().replace(/[\\/]+$/, '').replaceAll('\\', '/').toLowerCase();
  const frag = document.createDocumentFragment();
  const head = element('div', 'sidebar-projects-head');
  head.append(
    element('span', 'sidebar-projects-label', t('inspector.workingProjects')),
    element('span', 'sidebar-projects-count', String(items.length)),
  );
  frag.append(head);

  const list = element('div', 'sidebar-projects-list');
  for (const item of items) {
    const isCur = item.path.replaceAll('\\', '/').toLowerCase() === curKey;
    const btn = element('button', `sidebar-project-item${isCur ? ' active' : ''}`);
    btn.type = 'button';
    btn.title = item.path;
    btn.setAttribute('aria-current', isCur ? 'true' : 'false');
    btn.append(icon('folder', 'sidebar-project-icon'), element('span', 'sidebar-project-name', workspaceLabel(item.path)));
    if (item.activeCount > 0) {
      btn.append(element('span', 'sidebar-project-live', t('common.liveCount', { count: item.activeCount })));
    }
    btn.onclick = () => {
      if (!isCur) onSelectProjectHandler?.(item.path);
    };
    list.append(btn);
  }
  frag.append(list);
  host.replaceChildren(frag);
  host.classList.remove('hidden');
}

export async function renderSidebarTree(animateAll = false) {
  if (S.sidebarView !== 'tree') return;
  const body = $('#sidebar-tree-body');
  if (!body) return;
  const key = sidebarTreeKey();
  if (key !== S.treeCacheKey) {
    S.treeDirCache.clear();
    S.treeOpenFolders.clear();
    S.treeCacheKey = key;
    S.treeRootError = '';
  }
  const title = $('#sidebar-tree-title');
  const count = $('#sidebar-tree-count');
  if (title) {
    const ws = currentWorkspace();
    title.textContent = workspaceLabel(ws) || t('inspector.project');
    title.title = ws || '';
  }
  updateTreeRootCollapseUI();

  if (S.treeShowChangedOnly) {
    const token = ++S.treeRenderToken;
    try {
      const status = await loadGitTreeStatus();
      if (token !== S.treeRenderToken) return;
      body.replaceChildren();
      if (!status.isRepo) {
        body.append(element('p', 'sidebar-tree-empty', t('git.notRepo')));
        return;
      }
      const files = status.files || [];
      if (count) { count.textContent = String(files.length); count.classList.toggle('hidden', files.length === 0); }
      if (!files.length) {
        body.append(element('p', 'sidebar-tree-empty', t('git.clean')));
        return;
      }
      const map = new Map(files.map((f) => [String(f.path).replaceAll('\\', '/'), f]));
      body.append(buildGitTree(map));
      updateTreeSelection();
    } catch (error) {
      if (token === S.treeRenderToken) body.replaceChildren(element('p', 'sidebar-tree-empty', error.message));
    }
    return;
  }

  const token = ++S.treeRenderToken;
  if (!S.treeDirCache.has('')) {
    body.replaceChildren(element('p', 'sidebar-tree-empty', t('common.loading')));
    try { await loadTreeDirectory(''); } catch (error) { S.treeRootError = error.message; }
    if (token !== S.treeRenderToken) return;
  }
  if (!S.treeDirCache.has('')) {
    body.replaceChildren(element('p', 'sidebar-tree-empty', S.treeRootError || t('inspector.folderReadError')));
    return;
  }
  try { await loadGitTreeStatus(); } catch { S.gitTreeStatus = null; }
  if (token !== S.treeRenderToken) return;
  if (count) {
    count.classList.remove('hidden');
    count.textContent = S.treeFileCount.key === key ? String(S.treeFileCount.value) : '';
  }
  if (S.treeFileCount.key !== key || Date.now() - S.treeFileCount.at > 5000) void loadTreeFileCount(key);
  const scrollTop = body.scrollTop;
  S.treeListAnimator?.begin(animateAll);
  body.replaceChildren(buildTreeEntries(''));
  S.treeListAnimator?.end();
  body.scrollTop = scrollTop;
  updateTreeSelection();
}

export function setTreeChangedOnly(next) {
  S.treeShowChangedOnly = Boolean(next);
  const btn = $('#sidebar-tree-filter');
  if (btn) {
    btn.classList.toggle('active', S.treeShowChangedOnly);
    btn.setAttribute('aria-pressed', String(S.treeShowChangedOnly));
  }
  void renderSidebarTree(true);
}

export function collapseTreeFolders() {
  S.treeOpenFolders.clear();
  void renderSidebarTree(true);
}

export function refreshTree() { void renderSidebarTree(); }

export async function refreshTreeNow() {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    const dirs = ['', ...S.treeOpenFolders];
    S.treeDirCache.clear();
    S.treeDirPending.clear();
    S.treeRootError = '';
    S.gitTreeStatus = null;
    S.gitTreeFetchedAt = 0;
    S.treeFileCount = { key: '', value: 0, at: 0 };
    if (!S.treeShowChangedOnly) await Promise.all(dirs.map((d) => loadTreeDirectory(d).catch(() => null)));
    await renderSidebarTree(true);
  })().finally(() => { refreshInFlight = null; });
  return refreshInFlight;
}

export function parentDirOf(relPath) {
  const slash = relPath.lastIndexOf('/');
  return slash >= 0 ? relPath.slice(0, slash) : '';
}

export async function expandTreePath(dirPath) {
  const target = String(dirPath || '').replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
  if (!target) return;
  let current = '';
  for (const part of target.split('/')) {
    current = current ? `${current}/${part}` : part;
    S.treeOpenFolders.add(current);
    if (!S.treeDirCache.has(current)) {
      try { await loadTreeDirectory(current); } catch { break; }
    }
  }
}
