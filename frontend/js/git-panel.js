/** Source-control panel (SRP: working-tree groups only). */
import { S } from './state.js';
import { api, post } from './api.js';
import { copyEditorPath, editorAbsolutePath, openFileEditor, openInTree, reloadEditorTabs, renderEditor } from './editor-view.js';
import { renderGitGraph } from './git-graph.js';
import { setGitActionState } from './git-ops.js';
import { revealInFileExplorer, searchInDirectory, showContextMenu } from './tree-ops.js';
import { fileStatsNode, refreshTree, renderSidebarTree, setiFileIcon } from './tree-view.js';
import { showNotice } from './ui.js';
import { confirmDialog } from './confirm.js';
import { $, element, icon } from './dom.js';

export function gitTaskId() { return null; }

export function gitStatusKind(file) {
  if (file.conflicted) return 'conflicted';
  if (file.untracked || file.index === 'A' || file.worktree === 'A') return 'added';
  if (file.index === 'D' || file.worktree === 'D') return 'deleted';
  return 'modified';
}

export function gitActionButton(action, title, iconName, path, mode) {
  const btn = element('button', 'git-action');
  btn.type = 'button';
  btn.dataset.action = action;
  btn.dataset.path = path;
  if (mode) btn.dataset.mode = mode;
  btn.title = title;
  btn.setAttribute('aria-label', title);
  btn.append(icon(iconName));
  return btn;
}

export function gitRow(file, group) {
  const row = element('div', `git-row ${gitStatusKind(file)}`);
  row.dataset.path = file.path;
  row.dataset.group = group;
  const code = group === 'staged' ? file.index : file.worktree === ' ' ? file.index : file.worktree;
  row.append(element('span', `git-code ${gitStatusKind(file)}`, code === ' ' || code === '?' ? '•' : code));
  const path = element('button', 'git-path', file.path);
  path.type = 'button';
  path.dataset.action = 'git-open';
  path.dataset.path = file.path;
  path.title = file.path;
  row.append(setiFileIcon(file.path.split('/').pop() || file.path), path);
  // Line stats for this group: staged rows use the index diff, the rest use the working-tree diff.
  const stagedGroup = group === 'staged';
  const additions = (stagedGroup ? file.stagedAdditions : file.worktreeAdditions) || 0;
  const deletions = (stagedGroup ? file.stagedDeletions : file.worktreeDeletions) || 0;
  if (additions || deletions) row.append(fileStatsNode({ additions, deletions }));
  const actions = element('div', 'git-row-actions');
  if (group === 'staged') {
    actions.append(gitActionButton('git-unstage', 'Quitar del stage', 'minus', file.path));
    actions.append(gitActionButton('git-discard', 'Deshacer cambios preparados', 'undo', file.path, 'staged'));
  } else if (group === 'untracked') {
    actions.append(gitActionButton('git-stage', 'Añadir al stage', 'plus', file.path));
    actions.append(gitActionButton('git-discard', 'Eliminar archivo sin seguimiento', 'trash', file.path, 'untracked'));
  } else {
    actions.append(gitActionButton('git-stage', 'Añadir al stage', 'plus', file.path));
    actions.append(gitActionButton('git-discard', 'Descartar cambios', 'undo', file.path, 'worktree'));
  }
  row.append(actions);
  S.gitListAnimator.row(row, `${group}:${file.path}`);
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

export async function refreshGitFileViews(filePath, message = '') {
  await renderGitPanel(true);
  refreshTree();
  await reloadEditorTabs({ paths: filePath ? [filePath] : [], closeMissing: true });
  if (message) showNotice(message);
}

export function showGitFileContextMenu(event, filePath, group) {
  event.preventDefault();
  event.stopPropagation();
  const file = S.gitState?.files?.find((entry) => entry.path === filePath);
  if (!file) return;
  const staged = group === 'staged' || (file.staged && group !== 'untracked');
  const untracked = group === 'untracked' || file.untracked;
  const stageAction = staged
    ? { label: 'Quitar del stage', icon: 'minus', onSelect: async () => {
      await post('/api/workspace/git/unstage', { taskId: gitTaskId(), paths: [filePath] });
      await refreshGitFileViews(filePath, 'Cambios quitados del stage.');
    } }
    : { label: 'Añadir al stage', icon: 'plus', onSelect: async () => {
      await post('/api/workspace/git/stage', { taskId: gitTaskId(), paths: [filePath] });
      await refreshGitFileViews(filePath, 'Archivo añadido al stage.');
    } };
  const discardMode = untracked ? 'untracked' : staged ? 'staged' : 'worktree';
  const parentDir = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : '';
  showContextMenu(event.clientX, event.clientY, [
    untracked ? null : { label: 'Abrir cambios', icon: 'diff', onSelect: () => void openGitFileDiff(filePath, staged ? 'staged' : 'worktree') },
    { label: 'Abrir archivo', icon: 'file', onSelect: () => void openFileEditor(filePath) },
    untracked ? null : { label: 'Abrir archivo (HEAD)', icon: 'git', onSelect: () => void openGitFileDiff(filePath, 'head') },
    null,
    stageAction,
    null,
    { label: 'Revelar en el explorador de archivos', icon: 'folder', onSelect: () => void revealInFileExplorer(filePath) },
    { label: 'Revelar en vista Explorador', icon: 'tree', onSelect: () => void openFileEditor(filePath).then(() => openInTree(filePath)) },
    parentDir ? { label: 'Buscar en carpeta contenedora…', icon: 'search', onSelect: () => searchInDirectory(parentDir) } : null,
    null,
    { label: 'Copiar nombre', icon: 'copy', onSelect: () => void copyEditorPath(filePath.split('/').pop() || filePath) },
    { label: 'Copiar ruta', icon: 'copy', onSelect: () => void copyEditorPath(editorAbsolutePath(filePath)) },
    { label: 'Copiar ruta relativa', icon: 'copy', onSelect: () => void copyEditorPath(filePath) },
    null,
    { label: untracked ? 'Eliminar archivo' : 'Descartar cambios', icon: untracked ? 'trash' : 'undo', danger: true, onSelect: async () => {
      const ok = await confirmDialog({
        eyebrow: untracked ? 'ELIMINAR' : 'DESCARTAR',
        title: untracked ? '¿Eliminar archivo sin seguimiento?' : '¿Descartar cambios?',
        message: untracked ? `Se eliminará «${filePath}».` : `Se revertirán los cambios de «${filePath}».`,
        detail: 'Esta acción no se puede deshacer.',
        confirmText: untracked ? 'Eliminar' : 'Descartar',
        cancelText: 'Cancelar',
        variant: 'danger',
        iconName: untracked ? 'trash' : 'undo',
      });
      if (!ok) return;
      await post('/api/workspace/git/discard', { taskId: gitTaskId(), paths: [filePath], mode: discardMode });
      await refreshGitFileViews(filePath, untracked ? 'Archivo eliminado.' : 'Cambios descartados.');
    } },
  ]);
}

/** Files grouped the way the panel shows them, shared by the renderer and the bulk stage/unstage actions. */

export function gitGroups(status) {
  const files = status?.files || [];
  return {
    conflicted: files.filter((file) => file.conflicted),
    staged: files.filter((file) => file.staged && !file.conflicted),
    unstaged: files.filter((file) => !file.untracked && !file.conflicted && file.worktree !== ' '),
    untracked: files.filter((file) => file.untracked),
  };
}

export function gitGroup(title, files, group) {
  const details = element('details', 'git-group');
  S.gitListAnimator.row(details, `group:${title}`);
  // Remember collapsed groups across live refreshes; always forcing open made
  // the panel snap and jump while an agent was streaming file changes.
  details.open = S.gitGroupOpen?.get(title) ?? true;
  details.addEventListener('toggle', () => { S.gitGroupOpen.set(title, details.open); });
  const head = element('summary', 'git-group-title');
  head.append(element('span', 'git-group-name', title));
  const right = element('span', 'git-group-right');
  if (group === 'staged' || group === 'unstaged' || group === 'untracked') {
    const bulk = element('button', 'git-group-action');
    bulk.type = 'button';
    bulk.dataset.action = group === 'staged' ? 'git-unstage-group' : 'git-stage-group';
    bulk.dataset.group = group;
    bulk.title = group === 'staged' ? 'Quitar todo del stage' : 'Añadir todo al stage';
    bulk.setAttribute('aria-label', bulk.title);
    bulk.append(icon(group === 'staged' ? 'minus' : 'plus'));
    right.append(bulk);
  }
  right.append(element('span', 'git-group-count', String(files.length)));
  head.append(right);
  const body = element('div', 'git-group-body');
  for (const file of files) body.append(gitRow(file, group));
  details.append(head, body);
  return details;
}

export function renderGitFiles(status, animateAll = false) {
  const root = $('#git-status');
  if (!root) return;
  S.gitListAnimator.begin(animateAll);
  root.replaceChildren();
  if (!status || !status.isRepo) {
    const empty = element('p', 'git-empty', 'Este proyecto no es un repositorio Git.');
    S.gitListAnimator.row(empty, 'empty:none');
    root.append(empty);
    S.gitListAnimator.end();
    return;
  }
  const groups = gitGroups(status);
  if (groups.conflicted.length) root.append(gitGroup('Conflictos', groups.conflicted, 'unstaged'));
  if (groups.staged.length) root.append(gitGroup('Preparado', groups.staged, 'staged'));
  if (groups.unstaged.length) root.append(gitGroup('Cambios', groups.unstaged, 'unstaged'));
  if (groups.untracked.length) root.append(gitGroup('Sin seguimiento', groups.untracked, 'untracked'));
  if (!status.files.length) {
    const empty = element('p', 'git-empty', 'Sin cambios en el área de trabajo.');
    S.gitListAnimator.row(empty, 'empty:clean');
    root.append(empty);
  }
  S.gitListAnimator.end();
}

export async function renderGitPanel(force = false, scrollToBottom = false, animate = false) {
  const bar = $('#git-branch-bar');
  const root = $('#git-status');
  if (!bar || !root) return;
  const token = ++S.gitRenderToken;
  const taskId = gitTaskId();
  const params = taskId ? `?taskId=${encodeURIComponent(taskId)}` : '';
  const commitButton = $('#git-commit');
  const prevScrollTop = root.scrollTop;
  try {
    // Fetch both in parallel and paint once. Previously the bar was cleared
    // first and the branch <select> appended after a second fetch, so the bar
    // changed height twice per refresh and the whole tab jumped up/down.
    const [status, branches] = await Promise.all([
      api(`/api/workspace/git/status${params}`),
      api(`/api/workspace/git/branches${params}`).catch(() => null),
    ]);
    if (token !== S.gitRenderToken) return;
    S.gitState = status;
    S.gitTreeStatus = status;
    S.gitTreeFetchedAt = Date.now();
    if (!status.isRepo) {
      const frag = document.createDocumentFragment();
      const initButton = element('button', 'git-init-button');
      initButton.type = 'button';
      initButton.dataset.action = 'git-init';
      initButton.textContent = 'Inicializar repositorio';
      frag.append(initButton);
      bar.className = 'git-branch-bar plain';
      bar.replaceChildren(frag);
      renderGitFiles(status, animate);
      S.gitGraphVisible = false;
      $('#git-graph-panel')?.classList.add('hidden');
      if (commitButton) commitButton.disabled = true;
      setGitActionState(status);
      return;
    }
    // Commit only makes sense once something is staged.
    if (commitButton) commitButton.disabled = gitGroups(status).staged.length === 0;
    setGitActionState(status);
    const frag = document.createDocumentFragment();
    const name = element('span', 'git-branch-name');
    name.append(icon('git'), document.createTextNode(status.branch || '(sin rama)'));
    frag.append(name);
    if (status.detached) frag.append(element('span', 'git-badge', 'detached'));
    if (status.ahead) frag.append(element('span', 'git-badge ahead', `↑${status.ahead}`));
    if (status.behind) frag.append(element('span', 'git-badge behind', `↓${status.behind}`));
    const list = branches?.branches || [];
    if (list.length) {
      S.gitState.branches = list;
      const nextKey = `${branches.current || ''}|${list.join(',')}`;
      const prevSelect = bar.querySelector('select.git-branch-select');
      let select;
      if (prevSelect && S.gitBranchesKey === nextKey) {
        // Same branches: reuse the node so an open dropdown or focus survives live refreshes.
        select = prevSelect;
        if (select.value !== (branches.current || '')) select.value = branches.current || '';
      } else {
        select = element('select', 'git-branch-select');
        select.setAttribute('aria-label', 'Cambiar de rama');
        for (const branch of list) {
          const option = element('option', '', branch);
          option.value = branch;
          if (branch === branches.current) option.selected = true;
          select.append(option);
        }
        select.addEventListener('change', async () => {
          const target = select.value;
          const ok = await confirmDialog({
            eyebrow: 'CONTROL DE VERSIONES', title: '¿Cambiar de rama?', message: `Se cambiará a «${target}».`,
            detail: 'Los cambios sin commitear pueden bloquear el cambio o acompañarte a la nueva rama.', confirmText: 'Cambiar', cancelText: 'Cancelar', variant: 'warning', iconName: 'git',
          });
          if (!ok) { select.value = branches.current || ''; return; }
          try {
            await post('/api/workspace/git/checkout', { taskId, branch: target });
            showNotice(`Rama: ${target}`);
            await renderGitPanel(true);
            refreshTree();
            await reloadEditorTabs();
          } catch (error) { showNotice(error.message, true); select.value = branches.current || ''; }
        });
        S.gitBranchesKey = nextKey;
      }
      frag.append(select);
    }
    bar.className = 'git-branch-bar';
    bar.replaceChildren(frag);
    renderGitFiles(status, animate);
    if (S.gitGraphVisible) void renderGitGraph();
    // When the view is opened, show the newest changes first (the bottom of the list) while the group headers stay pinned.
    // Otherwise keep the scroll position so live refreshes don't yank the list.
    if (scrollToBottom) root.scrollTop = root.scrollHeight;
    else root.scrollTop = prevScrollTop;
    // Keep the filtered tree in sync when the fresh status arrives.
    if (S.sidebarView === 'tree' && S.treeShowChangedOnly) { S.renderSigs.delete('sidebar-tree'); void renderSidebarTree(); }
  } catch (error) {
    if (token !== S.gitRenderToken) return;
    bar.className = 'git-branch-bar';
    bar.replaceChildren(element('span', 'git-empty', error.message));
    root.replaceChildren();
    if (commitButton) commitButton.disabled = true;
  }
}
