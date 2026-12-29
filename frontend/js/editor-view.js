/** Strictly read-only tabbed Code & Diff viewer (syntax highlight, Find, Pin, Diff; zero write/save). */
import { S, currentWorkspace, persistSession } from './state.js';
import { api } from './api.js';
import { closeEditorFindWidget, revealEditorLine, runEditorFind } from './editor-find.js';
import { setCenterView, setSidebarView } from './shell.js';
import { searchInDirectory, showContextMenu } from './tree-ops.js';
import { expandTreePath, parentDirOf, renderSidebarTree, setTreeChangedOnly, setTreeRootCollapsed } from './tree-view.js';
import { showNotice } from './ui.js';
import { $, element, icon, safeStorage } from './dom.js';
import { highlightCode, languageFor } from './editor-highlighter.js';
import { isSvgPath, isTextPreviewPath, mediaKindFor, mountMediaViewer, renderTextDocument } from './media-viewer.js';
import { t } from './i18n.js';

let editorMediaHandle = null;

function disposeEditorMedia() {
  if (editorMediaHandle) {
    editorMediaHandle.dispose();
    editorMediaHandle = null;
  }
}

export function savePinnedTabs() {
  safeStorage('set', 'swe-pinned-tabs', JSON.stringify([...S.pinnedTabPaths]));
}

function forgetPinnedTabs(paths) {
  let changed = false;
  for (const path of paths || []) {
    if (S.pinnedTabPaths.delete(path)) changed = true;
  }
  if (changed) savePinnedTabs();
}

function sortEditorTabs() {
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

export function editorTab() {
  return S.editorTabs.find((tab) => tab.path === S.activeEditorPath) || null;
}

export function updateTreeSelection() {
  for (const row of document.querySelectorAll('#sidebar-tree-body .tree-file-row')) {
    row.classList.toggle('selected', Boolean(S.activeEditorPath && row.dataset.path === S.activeEditorPath));
  }
}

export function renderEditorTabs() {
  const bar = $('#editor-tabs');
  if (!bar) return;
  bar.replaceChildren();
  for (const tab of S.editorTabs) {
    const isCurrent = tab.path === S.activeEditorPath;
    const item = element('div', `editor-tab${isCurrent ? ' active' : ''}${tab.pinned ? ' pinned' : ''}`);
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
    pinBtn.title = tab.pinned ? t('editor.unpin') : t('editor.pin');
    pinBtn.setAttribute('aria-label', pinBtn.title);
    pinBtn.append(icon('pin', 'editor-tab-pin-icon'));
    item.append(pinBtn);

    const close = element('button', 'editor-tab-close');
    close.type = 'button';
    close.dataset.action = 'close-editor-tab';
    close.dataset.path = tab.path;
    close.setAttribute('aria-label', `${t('common.close')} ${tab.name}`);
    close.append(icon('close'));
    item.append(close);
    bar.append(item);
  }
  const active = bar.querySelector('.editor-tab.active');
  if (active) requestAnimationFrame(() => active.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
}

function renderEditorBreadcrumb(tab) {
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
  if (tab.binary) { code.replaceChildren(); return; }
  const highlighted = tab.content ? highlightCode(tab.content, tab.language) : '';
  // agent-lint-ignore sec-no-unsafe-html: highlightCode escapes file text safely
  code.innerHTML = (tab.content.endsWith('\n') || !tab.content) ? `${highlighted}\n` : highlighted;
}

export function clearEditorSearchTarget() {
  $('#editor-search-line')?.classList.add('hidden');
  $('#editor-gutter')?.querySelector('.editor-line-no.search-target')?.classList.remove('search-target');
}

export function setEditorSearchTarget(lineNumber) {
  const line = $('#editor-search-line');
  const gutter = $('#editor-gutter');
  const target = Math.max(1, Number(lineNumber) || 1);
  if (line) {
    line.style.top = `${12 + (target - 1) * 20}px`;
    line.classList.remove('hidden');
  }
  gutter?.children[target - 1]?.classList.add('search-target');
}

export function renderEditorGutter() {
  const tab = editorTab();
  const gutter = $('#editor-gutter');
  if (!tab || !gutter) return;
  const lines = tab.binary ? 0 : (tab.content ? tab.content.split('\n').length : 1);
  if (gutter.childElementCount === lines) return;
  const fragment = document.createDocumentFragment();
  for (let i = 1; i <= lines; i += 1) fragment.append(element('div', 'editor-line-no', String(i)));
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
  const pinBtn = $('#editor-pin-toggle');
  if (status) {
    const kb = Math.max(1, Math.round(tab.content.length / 1024));
    status.textContent = `${kb} KB · ${t('editor.readOnly')}`;
  }
  if (pinBtn) {
    pinBtn.classList.toggle('active', Boolean(tab.pinned));
    const span = pinBtn.querySelector('span');
    if (span) span.textContent = tab.pinned ? t('editor.pinned') : t('editor.pin');
  }
}

export function renderUnifiedDiff(diffText) {
  const viewer = element('div', 'diff-code-viewer');
  if (!diffText || !diffText.trim()) {
    viewer.append(element('div', 'diff-empty-viewer', t('editor.noDiff')));
    return viewer;
  }
  let oldLn = 0;
  let newLn = 0;
  let inHunk = false;
  for (const raw of diffText.split(/\r?\n/)) {
    if (raw.startsWith('@@')) {
      inHunk = true;
      const m = raw.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (m) { oldLn = Number(m[1]); newLn = Number(m[2]); }
      viewer.append(element('div', 'diff-line line-hunk', raw));
      continue;
    }
    if (!inHunk && (/^(diff --git |index |new file |deleted file |old mode |new mode |similarity |rename |copy )/.test(raw) || raw.startsWith('--- ') || raw.startsWith('+++ '))) continue;
    if (raw.startsWith('+') && !raw.startsWith('+++')) {
      const row = element('div', 'diff-line line-add');
      row.append(element('span', 'diff-ln', ''), element('span', 'diff-ln', String(newLn++)), element('span', 'diff-sign', '+'), element('span', 'diff-content', raw.slice(1)));
      viewer.append(row);
    } else if (raw.startsWith('-') && !raw.startsWith('---')) {
      const row = element('div', 'diff-line line-del');
      row.append(element('span', 'diff-ln', String(oldLn++)), element('span', 'diff-ln', ''), element('span', 'diff-sign', '-'), element('span', 'diff-content', raw.slice(1)));
      viewer.append(row);
    } else if (raw.startsWith(' ')) {
      const row = element('div', 'diff-line line-ctx');
      row.append(element('span', 'diff-ln', String(oldLn++)), element('span', 'diff-ln', String(newLn++)), element('span', 'diff-sign', ' '), element('span', 'diff-content', raw.slice(1)));
      viewer.append(row);
    }
  }
  return viewer;
}

async function showEditorDiff(tab) {
  const pane = $('#editor-diff');
  if (!pane) return;
  const token = ++S.editorDiffToken;
  pane.replaceChildren(element('div', 'diff-empty-viewer', t('common.loading')));
  try {
    const params = new URLSearchParams({ path: tab.path, mode: tab.diffMode || 'head' });
    const result = await api(`/api/workspace/git/diff?${params.toString()}`);
    if (token !== S.editorDiffToken) return;
    pane.replaceChildren(renderUnifiedDiff(result.diff || ''));
  } catch (error) {
    if (token === S.editorDiffToken) pane.replaceChildren(element('div', 'diff-empty-viewer', error.message));
  }
}

export function renderEditor() {
  persistSession();
  const tab = editorTab();
  renderEditorTabs();
  const empty = $('#editor-empty-state');
  const bar = $('.editor-bar');
  const body = $('.editor-body');
  if (!tab) {
    disposeEditorMedia();
    empty?.classList.remove('hidden');
    bar?.classList.add('hidden');
    body?.classList.add('hidden');
    closeEditorFindWidget();
    updateTreeSelection();
    return;
  }
  empty?.classList.add('hidden');
  bar?.classList.remove('hidden');
  body?.classList.remove('hidden');
  renderEditorBreadcrumb(tab);

  const notice = $('#editor-notice');
  const gutter = $('#editor-gutter');
  const scroll = $('#editor-scroll');
  const diffPane = $('#editor-diff');
  const mediaPane = $('#editor-media');
  const diffToggle = $('#editor-diff-toggle');
  const previewToggle = $('#editor-preview-toggle');
  const isMedia = Boolean(mediaKindFor(tab.path)) && !isSvgPath(tab.path);
  const canPreview = isTextPreviewPath(tab.path) || isSvgPath(tab.path);
  disposeEditorMedia();

  if (previewToggle) {
    previewToggle.classList.toggle('hidden', !canPreview);
    previewToggle.classList.toggle('active', Boolean(canPreview && tab.preview && !tab.diff));
  }

  if (notice) {
    if (tab.binary && !isMedia) {
      notice.textContent = t('editor.binaryNotice');
      notice.classList.remove('hidden');
    } else {
      notice.classList.add('hidden');
    }
  }
  diffToggle?.classList.toggle('active', Boolean(tab.diff));

  if ((isMedia || (canPreview && tab.preview)) && !tab.diff && mediaPane) {
    clearEditorSearchTarget();
    gutter?.classList.add('hidden');
    scroll?.classList.add('hidden');
    diffPane?.classList.add('hidden');
    mediaPane.classList.remove('hidden');
    updateEditorStatus();
    updateTreeSelection();
    if (isMedia || isSvgPath(tab.path)) {
      editorMediaHandle = mountMediaViewer(mediaPane, {
        url: `/api/workspace/media?path=${encodeURIComponent(tab.path)}`,
        filePath: tab.path,
      });
    } else {
      renderTextDocument(mediaPane, tab.content || '', tab.path);
    }
    return;
  }

  mediaPane?.classList.add('hidden');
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
  if (input) {
    input.value = tab.content;
    input.readOnly = true;
    input.scrollTop = 0;
    input.scrollLeft = 0;
  }
  if (scroll) { scroll.scrollTop = 0; scroll.scrollLeft = 0; }
  clearEditorSearchTarget();
  renderEditorHighlight();
  renderEditorGutter();
  updateEditorStatus();
  syncEditorScroll();
  updateTreeSelection();
  if (S.editorFindState.open) runEditorFind({ keepIndex: true });
}

export async function openFileEditor(relPath, { quiet = false, revealLine = 0, revealColumn = 0, matchLength = 0 } = {}) {
  const target = String(relPath || '').replaceAll('\\', '/').replace(/^\/+/, '');
  if (!target) return;
  let tab = S.editorTabs.find((item) => item.path === target);
  if (!tab) {
    const name = target.split('/').pop() || target;
    if (mediaKindFor(target) && !isSvgPath(target)) {
      tab = {
        path: target,
        name,
        content: '',
        binary: true,
        language: 'plaintext',
        diff: false,
        pinned: S.pinnedTabPaths.has(target),
      };
      S.editorTabs.push(tab);
      sortEditorTabs();
    } else {
      try {
        const result = await api(`/api/workspace/file?path=${encodeURIComponent(target)}`);
        tab = {
          path: target,
          name,
          content: result.content || '',
          binary: result.binary === true,
          language: languageFor(name),
          diff: false,
          preview: isTextPreviewPath(target) || isSvgPath(target),
          pinned: S.pinnedTabPaths.has(target),
        };
        S.editorTabs.push(tab);
        sortEditorTabs();
      } catch (error) {
        if (!quiet) showNotice(error.message, true);
        return;
      }
    }
  }
  S.activeEditorPath = target;
  setCenterView('code');
  renderEditor();
  if (revealLine > 0) {
    requestAnimationFrame(() => revealEditorLine(tab, revealLine, revealColumn, matchLength));
  }
}

export async function openInTree(relPath) {
  const path = String(relPath || '').replaceAll('\\', '/').replace(/^\/+/, '');
  setTreeChangedOnly(false);
  setSidebarView('tree');
  if (S.treeRootCollapsed) setTreeRootCollapsed(false);
  if (!path) return;
  await expandTreePath(parentDirOf(path));
  await renderSidebarTree();
  requestAnimationFrame(() => {
    updateTreeSelection();
    document.querySelector(`#sidebar-tree-body .tree-file-row[data-path="${CSS.escape(path)}"]`)?.scrollIntoView({ block: 'nearest' });
  });
}

export function closeEditorTab(path) {
  const idx = S.editorTabs.findIndex((item) => item.path === path);
  if (idx < 0) return;
  S.closedEditorTabsHistory.push(path);
  if (S.closedEditorTabsHistory.length > 50) S.closedEditorTabsHistory.shift();
  S.editorTabs.splice(idx, 1);
  forgetPinnedTabs([path]);
  if (S.activeEditorPath === path) S.activeEditorPath = S.editorTabs[Math.min(idx, S.editorTabs.length - 1)]?.path ?? null;
  renderEditor();
}

export function closeEditorTabs(paths) {
  const targets = new Set(paths);
  if (!targets.size) return;
  for (const p of paths) S.closedEditorTabsHistory.push(p);
  const remaining = S.editorTabs.filter((tab) => !targets.has(tab.path));
  S.editorTabs.splice(0, S.editorTabs.length, ...remaining);
  forgetPinnedTabs([...targets]);
  if (!remaining.some((tab) => tab.path === S.activeEditorPath)) {
    S.activeEditorPath = remaining[0]?.path ?? null;
  }
  renderEditor();
}

export function closeAllEditorTabs() {
  closeEditorTabs(S.editorTabs.map((t) => t.path));
}

export function editorAbsolutePath(path) {
  const ws = currentWorkspace();
  if (!ws) return path;
  return `${ws.replace(/[\\/]+$/, '')}\\${path.replaceAll('/', '\\')}`;
}

export async function copyEditorPath(path) {
  try {
    await navigator.clipboard.writeText(path);
    showNotice(t('common.copied'));
  } catch {
    showNotice(t('errors.copyFailed'), true);
  }
}

function showEditorTabContextMenu(event, path) {
  const tab = S.editorTabs.find((item) => item.path === path);
  if (!tab) return;
  event.preventDefault();
  event.stopPropagation();
  const parentDir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  showContextMenu(event.clientX, event.clientY, [
    { label: tab.pinned ? t('editor.unpin') : t('editor.pin'), icon: tab.pinned ? 'pin-off' : 'pin', onSelect: () => togglePinEditorTab(path) },
    { label: tab.diff ? t('editor.closeDiff') : t('editor.diff'), icon: 'diff', onSelect: () => { S.activeEditorPath = path; tab.diff = !tab.diff; renderEditor(); } },
    null,
    { label: t('common.close'), icon: 'close', onSelect: () => closeEditorTab(path) },
    { label: t('editor.closeOthers'), icon: 'close', onSelect: () => closeEditorTabs(S.editorTabs.filter((i) => i.path !== path && !i.pinned).map((i) => i.path)) },
    { label: t('editor.closeAll'), icon: 'close', onSelect: () => closeAllEditorTabs() },
    null,
    { label: t('inspector.revealInTree'), icon: 'tree', onSelect: () => void openInTree(path) },
    parentDir ? { label: t('inspector.searchInDir'), icon: 'search', onSelect: () => searchInDirectory(parentDir) } : null,
    null,
    { label: t('inspector.copyPath'), icon: 'copy', onSelect: () => void copyEditorPath(editorAbsolutePath(path)) },
    { label: t('inspector.copyRelPath'), icon: 'copy', onSelect: () => void copyEditorPath(path) },
  ]);
}
