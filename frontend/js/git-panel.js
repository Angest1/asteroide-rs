/** Strictly read-only Source Control panel (branch info, changed files, commit history). */
import { S } from './state.js';
import { api } from './api.js';
import { copyEditorPath, editorAbsolutePath, openFileEditor, openInTree, renderEditor } from './editor-view.js';
import { renderGitGraph } from './git-graph.js';
import { searchInDirectory, showContextMenu } from './tree-ops.js';
import { fileStatsNode, setiFileIcon } from './tree-view.js';
import { $, element, icon } from './dom.js';
import { t } from './i18n.js';

export function gitStatusKind(file) {
  if (file.conflicted) return 'conflicted';
  if (file.untracked || file.index === 'A' || file.worktree === 'A') return 'added';
  if (file.index === 'D' || file.worktree === 'D') return 'deleted';
  return 'modified';
}

function gitRow(file, group) {
  const row = element('div', `git-row ${gitStatusKind(file)}`);
  row.dataset.path = file.path;
  row.dataset.group = group;
  const code = group === 'staged' ? file.index : file.worktree === ' ' ? file.index : file.worktree;
  row.append(element('span', `git-code ${gitStatusKind(file)}`, code === ' ' || code === '?' ? '•' : code));
  const pathBtn = element('button', 'git-path', file.path);
  pathBtn.type = 'button';
  pathBtn.dataset.action = 'git-open';
  pathBtn.dataset.path = file.path;
  pathBtn.dataset.group = group;
  pathBtn.title = file.path;
  row.append(setiFileIcon(file.path.split('/').pop() || file.path), pathBtn);
  const stagedGroup = group === 'staged';
  const additions = (stagedGroup ? file.stagedAdditions : file.worktreeAdditions) || 0;
  const deletions = (stagedGroup ? file.stagedDeletions : file.worktreeDeletions) || 0;
  if (additions || deletions) row.append(fileStatsNode({ additions, deletions }));
  S.gitListAnimator?.row(row, `${group}:${file.path}`);
  return row;
}

export async function openGitFileDiff(filePath, mode = 'head') {
  await openFileEditor(filePath);
  const tab = S.editorTabs.find((item) => item.path === filePath);
  if (!tab) return;
  S.activeEditorPath = filePath;
  tab.diffMode = mode;
  tab.diff = true;
  renderEditor();
}

export function showGitFileContextMenu(event, filePath, group) {
  event.preventDefault();
  event.stopPropagation();
  const file = S.gitState?.files?.find((entry) => entry.path === filePath);
  if (!file) return;
  const staged = group === 'staged' || (file.staged && group !== 'untracked');
  const untracked = group === 'untracked' || file.untracked;
  const parentDir = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : '';
  showContextMenu(event.clientX, event.clientY, [
    untracked ? null : { label: t('git.openChanges', null, 'Abrir cambios'), icon: 'diff', onSelect: () => void openGitFileDiff(filePath, staged ? 'staged' : 'worktree') },
    { label: t('inspector.openFile', null, 'Abrir archivo'), icon: 'file', onSelect: () => void openFileEditor(filePath) },
    untracked ? null : { label: t('git.openHeadDiff', null, 'Ver diff contra HEAD'), icon: 'git', onSelect: () => void openGitFileDiff(filePath, 'head') },
    null,
    { label: t('inspector.revealInTree', null, 'Revelar en Explorador'), icon: 'tree', onSelect: () => void openInTree(filePath) },
    parentDir ? { label: t('inspector.searchInDir', null, 'Buscar en carpeta contenedora…'), icon: 'search', onSelect: () => searchInDirectory(parentDir) } : null,
    null,
    { label: t('inspector.copyName', null, 'Copiar nombre'), icon: 'copy', onSelect: () => void copyEditorPath(filePath.split('/').pop() || filePath) },
    { label: t('inspector.copyPath', null, 'Copiar ruta'), icon: 'copy', onSelect: () => void copyEditorPath(editorAbsolutePath(filePath)) },
    { label: t('inspector.copyRelPath', null, 'Copiar ruta relativa'), icon: 'copy', onSelect: () => void copyEditorPath(filePath) },
  ]);
}

export function gitGroups(status) {
  const files = status?.files || [];
  return {
    conflicted: files.filter((file) => file.conflicted),
    staged: files.filter((file) => file.staged && !file.conflicted),
    unstaged: files.filter((file) => !file.untracked && !file.conflicted && file.worktree !== ' '),
    untracked: files.filter((file) => file.untracked),
  };
}

function gitGroup(title, files, group) {
  const details = element('details', 'git-group');
  S.gitListAnimator?.row(details, `group:${title}`);
  details.open = S.gitGroupOpen?.get(title) ?? true;
  details.addEventListener('toggle', () => { S.gitGroupOpen.set(title, details.open); });
  const head = element('summary', 'git-group-title');
  head.append(element('span', 'git-group-name', title));
  const right = element('span', 'git-group-right');
  right.append(element('span', 'git-group-count', String(files.length)));
  head.append(right);
  const body = element('div', 'git-group-body');
  for (const file of files) body.append(gitRow(file, group));
  details.append(head, body);
  return details;
}

function renderGitFiles(status, animateAll = false) {
  const root = $('#git-status');
  if (!root) return;
  S.gitListAnimator?.begin(animateAll);
  root.replaceChildren();
  if (!status || !status.isRepo) {
    root.append(element('p', 'git-empty', t('git.notRepo', null, 'Este proyecto no es un repositorio Git.')));
    S.gitListAnimator?.end();
    return;
  }
  const groups = gitGroups(status);
  if (groups.conflicted.length) root.append(gitGroup(t('git.groupConflicted', null, 'Conflictos'), groups.conflicted, 'unstaged'));
  if (groups.staged.length) root.append(gitGroup(t('git.groupStaged', null, 'Preparado'), groups.staged, 'staged'));
  if (groups.unstaged.length) root.append(gitGroup(t('git.groupChanges', null, 'Cambios'), groups.unstaged, 'unstaged'));
  if (groups.untracked.length) root.append(gitGroup(t('git.groupUntracked', null, 'Sin seguimiento'), groups.untracked, 'untracked'));
  if (!status.files.length) {
    root.append(element('p', 'git-empty', t('git.clean', null, 'Sin cambios en el área de trabajo.')));
  }
  S.gitListAnimator?.end();
}

export async function renderGitPanel(animate = false) {
  const bar = $('#git-branch-bar');
  const root = $('#git-status');
  if (!bar || !root) return;
  const token = ++S.gitRenderToken;
  const prevScrollTop = root.scrollTop;
  try {
    const [status, branches] = await Promise.all([
      api('/api/workspace/git/status'),
      api('/api/workspace/git/branches').catch(() => null),
    ]);
    if (token !== S.gitRenderToken) return;
    S.gitState = status;
    S.gitTreeStatus = status;
    S.gitTreeFetchedAt = Date.now();
    if (!status.isRepo) {
      bar.className = 'git-branch-bar plain';
      bar.replaceChildren(element('span', 'git-empty', t('git.notRepo', null, 'Este proyecto no es un repositorio Git.')));
      renderGitFiles(status, animate);
      $('#git-graph-panel')?.classList.add('hidden');
      return;
    }

    const frag = document.createDocumentFragment();
    const name = element('span', 'git-branch-name');
    name.append(icon('git'), document.createTextNode(status.branch || '(HEAD)'));
    frag.append(name);
    if (status.detached) frag.append(element('span', 'git-badge', 'detached'));
    if (status.ahead) frag.append(element('span', 'git-badge ahead', `↑${status.ahead}`));
    if (status.behind) frag.append(element('span', 'git-badge behind', `↓${status.behind}`));
    const localCount = branches?.local?.length || 0;
    if (localCount > 1) {
      const bBadge = element('span', 'git-badge', `${localCount} ${t('git.branches', null, 'ramas')}`);
      bBadge.title = (branches.local || []).join(', ');
      frag.append(bBadge);
    }
    bar.className = 'git-branch-bar';
    bar.replaceChildren(frag);
    renderGitFiles(status, animate);
    $('#git-graph-panel')?.classList.remove('hidden');
    void renderGitGraph();
    root.scrollTop = prevScrollTop;
  } catch (error) {
    if (token !== S.gitRenderToken) return;
    bar.className = 'git-branch-bar';
    bar.replaceChildren(element('span', 'git-empty', error.message));
    root.replaceChildren();
  }
}
