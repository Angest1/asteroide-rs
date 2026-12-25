/** Commit history graph (SRP: graph rendering only). */
import { S } from './state.js';
import { post } from './api.js';
import { copyEditorPath, editorAbsolutePath, openFileEditor, openInTree, reloadEditorTabs } from './editor-view.js';
import { gitCheckoutBranch, gitRefreshAfterAction } from './git-ops.js';
import { gitTaskId, renderGitPanel } from './git-panel.js';
import { revealInFileExplorer, showContextMenu } from './tree-ops.js';
import { copyText, showNotice } from './ui.js';
import { confirmDialog, promptDialog } from './confirm.js';
import { $, element, icon } from './dom.js';

export function gitGraphLaneLayout(commits) {
  const lanes = [];
  const rows = [];
  for (const commit of commits) {
    let lane = lanes.indexOf(commit.hash);
    if (lane < 0) { lane = lanes.length; lanes.push(commit.hash); }
    const before = [...lanes];
    const parents = commit.parents || [];
    lanes.splice(lane, 1);
    if (parents.length) {
      lanes.splice(lane, 0, parents[0]);
      for (let index = 1; index < parents.length; index += 1) lanes.splice(lane + index, 0, parents[index]);
    }
    for (let index = lanes.length - 1; index > 0; index -= 1) {
      if (lanes.indexOf(lanes[index]) !== index) lanes.splice(index, 1);
    }
    rows.push({ commit, lane, lanes: before, nextLanes: [...lanes], merge: parents.length > 1 });
  }
  return rows;
}

export function gitGraphX(lane) { return 12 + lane * 16; }

export function gitGraphConnections(row) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'git-graph-connections');
  const width = Math.max(76, gitGraphX(Math.max(row.lanes.length, row.nextLanes.length) - 1) + 4);
  svg.setAttribute('viewBox', `0 0 ${width} 32`);
  svg.style.width = `${width}px`;
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const currentX = gitGraphX(row.lane);
  const parents = row.commit.parents || [];
  for (let index = 0; index < parents.length; index += 1) {
    const parentLane = row.nextLanes.indexOf(parents[index]);
    if (parentLane < 0) continue;
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    const targetX = gitGraphX(parentLane);
    path.setAttribute('d', `M ${currentX} 16 C ${currentX} 23, ${targetX} 25, ${targetX} 32`);
    path.setAttribute('class', index === 0 ? 'git-graph-connection primary' : 'git-graph-connection merge');
    svg.append(path);
  }
  return svg;
}

export async function loadGitCommitFiles(commit, files) {
  const existing = S.gitGraphFileRequests.get(commit.hash);
  if (existing) return existing;
  const request = post('/api/workspace/git/commit-files', { taskId: gitTaskId(), hash: commit.hash })
    .then((entries) => {
      if (!S.gitGraphExpanded.has(commit.hash)) return;
      files.replaceChildren();
      if (!entries.length) files.append(element('span', 'git-graph-empty', 'Este commit no tiene archivos visibles.'));
      for (const file of entries) {
        const fileRow = element('div', 'git-graph-file');
        fileRow.dataset.path = file.path;
        const status = element('span', `git-graph-file-status${file.status === 'D' ? ' deleted' : ''}`, file.status);
        fileRow.append(status, element('span', '', file.oldPath ? `${file.oldPath} → ${file.path}` : file.path));
        fileRow.addEventListener('dblclick', () => void showGitCommit(commit));
        fileRow.addEventListener('contextmenu', (event) => {
          event.preventDefault();
          event.stopPropagation();
          showContextMenu(event.clientX, event.clientY, [
            file.status === 'D' ? null : { label: 'Abrir archivo', icon: 'file', onSelect: () => void openFileEditor(file.path) },
            file.status === 'D' ? null : { label: 'Revelar en el explorador de archivos', icon: 'folder', onSelect: () => void revealInFileExplorer(file.path) },
            file.status === 'D' ? null : { label: 'Revelar en vista Explorador', icon: 'tree', onSelect: () => void openFileEditor(file.path).then(() => openInTree(file.path)) },
            null,
            { label: 'Copiar nombre', icon: 'copy', onSelect: () => void copyEditorPath(file.path.split('/').pop() || file.path) },
            { label: 'Copiar ruta', icon: 'copy', onSelect: () => void copyEditorPath(editorAbsolutePath(file.path)) },
            { label: 'Copiar ruta relativa', icon: 'copy', onSelect: () => void copyEditorPath(file.path) },
            null,
            { label: 'Ver cambios del commit', icon: 'diff', onSelect: () => void showGitCommit(commit) },
          ]);
        });
        files.append(fileRow);
      }
    })
    .catch((error) => files.replaceChildren(element('span', 'git-graph-empty', error.message)))
    .finally(() => S.gitGraphFileRequests.delete(commit.hash));
  S.gitGraphFileRequests.set(commit.hash, request);
  return request;
}

export function gitGraphRefName(ref) {
    return String(ref || '').replace(/^HEAD -> /, '').replace(/^refs\/heads\//, '');
  }

export function showGitCommitDialog(commit, diff) {
    const dialog = document.createElement('dialog');
    dialog.className = 'git-history-dialog';
    const heading = element('div', 'git-history-heading');
    heading.append(element('strong', '', `${commit.shortHash} · ${commit.subject}`), element('span', '', `${commit.author} · ${commit.date}`));
    const close = element('button', 'icon-button', '×');
    close.type = 'button';
    close.setAttribute('aria-label', 'Cerrar');
    close.addEventListener('click', () => dialog.close());
    heading.append(close);
    dialog.append(heading, element('pre', 'git-history-diff', diff || 'Este commit no tiene cambios visibles.'));
    document.body.append(dialog);
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
    dialog.showModal();
  }

export async function showGitCommit(commit) {
    try {
      const diff = await post('/api/workspace/git/show-commit', { taskId: gitTaskId(), hash: commit.hash });
      showGitCommitDialog(commit, diff);
    } catch (error) { showNotice(error.message, true); }
  }

export function graphBranchRefs(commit) {
    return (commit.refs || []).map(gitGraphRefName).filter((ref) => ref && ref !== 'HEAD');
  }

export function showGitGraphCommitMenu(commit, event) {
    const refs = graphBranchRefs(commit);
    showContextMenu(event.clientX, event.clientY, [
      { label: 'Ver cambios del commit', icon: 'diff', onSelect: () => void showGitCommit(commit) },
      { label: 'Copiar hash completo', icon: 'copy', onSelect: () => void copyText(commit.hash, event.target) },
      { label: 'Comparar con rama o tag…', icon: 'diff', onSelect: async () => {
        const ref = await promptDialog({
          eyebrow: 'GRAPH', title: 'Comparar commit', label: 'Rama, remoto o tag',
          placeholder: 'main, origin/main o v1.0.0', confirmText: 'Comparar', iconName: 'diff',
          validate: (value) => value.trim() ? null : 'Escribe una referencia.',
        });
        if (!ref?.trim()) return;
        try {
          const diff = await post('/api/workspace/git/compare', { taskId: gitTaskId(), left: commit.hash, right: ref.trim() });
          showGitCommitDialog({ ...commit, subject: `${commit.subject} ↔ ${ref.trim()}` }, diff);
        } catch (error) { showNotice(error.message, true); }
      } },
      { label: 'Checkout (Detached)', icon: 'git', onSelect: async () => {
        const ok = await confirmDialog({
          eyebrow: 'GRAPH', title: '¿Cambiar a detached HEAD?', message: `Se abrirá ${commit.shortHash} sin una rama activa.`,
          detail: 'Crea una rama antes de hacer commits si quieres conservarlos.', confirmText: 'Checkout detached', cancelText: 'Cancelar', variant: 'warning', iconName: 'git',
        });
        if (!ok) return;
        try {
          await post('/api/workspace/git/checkout-detached', { taskId: gitTaskId(), hash: commit.hash });
          await reloadEditorTabs();
          await gitRefreshAfterAction(`Detached HEAD: ${commit.shortHash}.`);
        } catch (error) { showNotice(error.message, true); }
      } },
      { label: 'Crear rama desde este commit…', icon: 'git', onSelect: async () => {
        const name = await promptDialog({
          eyebrow: 'GRAPH', title: 'Crear rama desde commit', label: 'Nombre de la rama',
          placeholder: 'feature/nueva-rama', confirmText: 'Crear rama', iconName: 'git',
          validate: (value) => value.trim() ? null : 'Escribe un nombre de rama.',
        });
        if (!name?.trim()) return;
        try {
          await post('/api/workspace/git/branch-create', { taskId: gitTaskId(), name: name.trim(), from: commit.hash });
          await gitRefreshAfterAction(`Rama creada desde ${commit.shortHash}.`);
          if (S.gitGraphVisible) await renderGitGraph();
        } catch (error) { showNotice(error.message, true); }
      } },
      { label: 'Crear tag desde este commit…', icon: 'tag', onSelect: async () => {
        const name = await promptDialog({
          eyebrow: 'GRAPH', title: 'Crear tag', label: 'Nombre del tag',
          placeholder: 'v1.0.0', confirmText: 'Crear tag', iconName: 'tag',
          validate: (value) => value.trim() ? null : 'Escribe un nombre de tag.',
        });
        if (!name?.trim()) return;
        try {
          await post('/api/workspace/git/tag-create', { taskId: gitTaskId(), name: name.trim(), hash: commit.hash });
          await gitRefreshAfterAction(`Tag creado desde ${commit.shortHash}.`);
          if (S.gitGraphVisible) await renderGitGraph();
        } catch (error) { showNotice(error.message, true); }
      } },
      { label: 'Aplicar commit (Cherry-pick)', icon: 'git', onSelect: async () => {
        const ok = await confirmDialog({
          eyebrow: 'GRAPH', title: '¿Aplicar este commit?', message: `Se aplicará ${commit.shortHash} sobre la rama actual.`,
          detail: 'Si hay conflictos, podrás resolverlos o abortar la operación.', confirmText: 'Cherry-pick', cancelText: 'Cancelar', variant: 'warning', iconName: 'git',
        });
        if (!ok) return;
        try {
          await post('/api/workspace/git/cherry-pick', { taskId: gitTaskId(), hash: commit.hash });
          await gitRefreshAfterAction(`Commit aplicado: ${commit.shortHash}.`);
          if (S.gitGraphVisible) await renderGitGraph();
        } catch (error) { showNotice(error.message, true); await renderGitPanel(true); }
      } },
      { label: 'Revertir commit…', icon: 'undo', danger: true, onSelect: async () => {
        const ok = await confirmDialog({
          eyebrow: 'GRAPH', title: '¿Revertir este commit?', message: `Se creará un nuevo commit que deshace ${commit.shortHash}.`,
          detail: 'La acción conserva el historial y puede producir conflictos.', confirmText: 'Revertir', cancelText: 'Cancelar', variant: 'warning', iconName: 'undo',
        });
        if (!ok) return;
        try {
          await post('/api/workspace/git/revert', { taskId: gitTaskId(), hash: commit.hash });
          await gitRefreshAfterAction(`Commit revertido: ${commit.shortHash}.`);
          if (S.gitGraphVisible) await renderGitGraph();
        } catch (error) { showNotice(error.message, true); await renderGitPanel(true); }
      } },
      refs.length ? null : undefined,
      ...refs.map((ref) => ({ label: `Cambiar a ${ref}`, icon: 'git', onSelect: () => void gitCheckoutBranch(ref) })),
    ]);
  }

export async function renderGitGraph() {
    const panel = $('#git-graph-panel');
    const list = $('#git-graph-list');
    const count = $('#git-graph-count');
    if (!panel || !list || !S.gitGraphVisible || !S.gitState?.isRepo) return;
    const request = ++S.gitGraphRequest;
    if (!list.children.length) list.append(element('div', 'git-graph-empty', 'Cargando historial…'));
    try {
      const commits = await post('/api/workspace/git/graph', { taskId: gitTaskId(), limit: S.gitGraphLimit });
      if (request !== S.gitGraphRequest || !S.gitGraphVisible) return;
      count.textContent = `${commits.length} commit${commits.length === 1 ? '' : 's'}`;
      list.replaceChildren();
      if (!commits.length) {
        list.append(element('div', 'git-graph-empty', S.gitState?.upstream
          ? 'No hay historial remoto descargado. Ejecuta Fetch para actualizarlo.'
          : 'Este repositorio no tiene una rama remota configurada.'));
        return;
      }
      const lanes = gitGraphLaneLayout(commits);
      for (const row of lanes) {
        const item = element('div', 'git-graph-row');
        const expanded = S.gitGraphExpanded.has(row.commit.hash);
        if (expanded) item.classList.add('expanded');
        item.title = `${row.commit.hash} · ${row.commit.subject}`;
        item.addEventListener('click', (event) => {
          if (event.target instanceof Element && event.target.closest('button')) return;
          const expanded = S.gitGraphExpanded.has(row.commit.hash);
          if (expanded) {
            S.gitGraphExpanded.delete(row.commit.hash);
            item.classList.remove('expanded');
            item.querySelector('.git-graph-files')?.remove();
            return;
          }
          S.gitGraphExpanded.add(row.commit.hash);
          item.classList.add('expanded');
          const files = element('div', 'git-graph-files');
          files.append(element('span', 'git-graph-empty', 'Cargando archivos…'));
          item.append(files);
          void loadGitCommitFiles(row.commit, files);
        });
        item.addEventListener('contextmenu', (event) => {
          event.preventDefault();
          showGitGraphCommitMenu(row.commit, event);
        });
        const lanes = element('div', 'git-graph-lanes');
        lanes.append(gitGraphConnections(row));
        const width = Math.max(1, row.lanes.length);
        for (let lane = 0; lane < width; lane += 1) {
          const line = element('span', `git-graph-lane${row.merge ? ' merge' : ''}`);
          line.style.left = `${12 + lane * 16}px`;
          lanes.append(line);
        }
        const node = element('span', `git-graph-node${row.merge ? ' merge' : ''}`);
        node.style.left = `${12 + row.lane * 16}px`;
        lanes.append(node);
        item.append(lanes);
        const copy = element('div', 'git-graph-copy');
        copy.append(element('span', 'git-graph-subject', row.commit.subject || '(sin mensaje)'));
        const meta = element('div', 'git-graph-meta');
        meta.append(element('span', 'git-graph-hash', row.commit.shortHash), element('span', '', row.commit.date));
        if (row.commit.direction) meta.append(element('span', `git-graph-direction ${row.commit.direction}`, row.commit.direction === 'incoming' ? '↓ incoming' : '↑ outgoing'));
        const refList = element('span', 'git-graph-refs');
        for (const ref of graphBranchRefs(row.commit)) refList.append(element('span', 'git-graph-ref', ref));
        meta.append(refList);
        copy.append(meta);
        item.append(copy);
        list.append(item);
        if (expanded) {
          const files = element('div', 'git-graph-files');
          files.append(element('span', 'git-graph-empty', 'Cargando archivos…'));
          item.append(files);
          void loadGitCommitFiles(row.commit, files);
        }
      }
      const more = $('#git-graph-more');
      if (more) more.disabled = commits.length < S.gitGraphLimit;
    } catch (error) {
      if (request === S.gitGraphRequest) list.replaceChildren(element('div', 'git-graph-empty', error.message));
    }
  }

export function toggleGitGraph(force) {
    S.gitGraphVisible = force ?? !S.gitGraphVisible;
    const panel = $('#git-graph-panel');
    const toggle = $('#git-graph-toggle');
    panel?.classList.toggle('hidden', !S.gitGraphVisible);
    toggle?.setAttribute('aria-pressed', String(S.gitGraphVisible));
    toggle?.classList.toggle('active', S.gitGraphVisible);
    if (S.gitGraphVisible) { S.gitGraphLimit = 100; void renderGitGraph(); }
  }
