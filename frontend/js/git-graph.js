/** Strictly read-only Git commit history graph (fixes `undefined commits` bug). */
import { S } from './state.js';
import { api } from './api.js';
import { copyEditorPath, editorAbsolutePath, openFileEditor, openInTree } from './editor-view.js';
import { showContextMenu } from './tree-ops.js';
import { copyText, showNotice } from './ui.js';
import { $, element } from './dom.js';
import { t, tPlural } from './i18n.js';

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
      for (let i = 1; i < parents.length; i += 1) lanes.splice(lane + i, 0, parents[i]);
    }
    for (let i = lanes.length - 1; i > 0; i -= 1) {
      if (lanes.indexOf(lanes[i]) !== i) lanes.splice(i, 1);
    }
    rows.push({ commit, lane, lanes: before, nextLanes: [...lanes], merge: parents.length > 1 });
  }
  return rows;
}

function gitGraphX(lane) { return 12 + lane * 16; }

function gitGraphConnections(row) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'git-graph-connections');
  const width = Math.max(76, gitGraphX(Math.max(row.lanes.length, row.nextLanes.length) - 1) + 4);
  svg.setAttribute('viewBox', `0 0 ${width} 32`);
  svg.style.width = `${width}px`;
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const currentX = gitGraphX(row.lane);
  const parents = row.commit.parents || [];
  for (let i = 0; i < parents.length; i += 1) {
    const parentLane = row.nextLanes.indexOf(parents[i]);
    if (parentLane < 0) continue;
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    const targetX = gitGraphX(parentLane);
    path.setAttribute('d', `M ${currentX} 16 C ${currentX} 23, ${targetX} 25, ${targetX} 32`);
    path.setAttribute('class', i === 0 ? 'git-graph-connection primary' : 'git-graph-connection merge');
    svg.append(path);
  }
  return svg;
}

function showGitCommitDialog(commit, diff) {
  const dialog = document.createElement('dialog');
  dialog.className = 'git-history-dialog';
  const heading = element('div', 'git-history-heading');
  heading.append(
    element('strong', '', `${commit.shortHash} · ${commit.subject}`),
    element('span', '', `${commit.author} · ${commit.date}`),
  );
  const close = element('button', 'icon-button', '×');
  close.type = 'button';
  close.setAttribute('aria-label', t('common.close'));
  close.addEventListener('click', () => dialog.close());
  heading.append(close);
  dialog.append(heading, element('pre', 'git-history-diff', diff || t('git.noVisibleChanges', null, 'Este commit no tiene cambios visibles.')));
  document.body.append(dialog);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
  dialog.showModal();
}

export async function showGitCommit(commit) {
  try {
    const res = await api(`/api/workspace/git/show-commit?hash=${encodeURIComponent(commit.hash)}`);
    const diff = typeof res === 'string' ? res : (res?.diff || '');
    showGitCommitDialog(commit, diff);
  } catch (error) {
    showNotice(error.message, true);
  }
}

async function loadGitCommitFiles(commit, filesEl) {
  const existing = S.gitGraphFileRequests.get(commit.hash);
  if (existing) return existing;
  const request = api(`/api/workspace/git/commit-files?hash=${encodeURIComponent(commit.hash)}`)
    .then((res) => {
      const entries = Array.isArray(res) ? res : (res?.files || []);
      if (!S.gitGraphExpanded.has(commit.hash)) return;
      filesEl.replaceChildren();
      if (!entries.length) {
        filesEl.append(element('span', 'git-graph-empty', t('git.noVisibleFiles', null, 'Este commit no tiene archivos visibles.')));
      }
      for (const file of entries) {
        const fileRow = element('div', 'git-graph-file');
        fileRow.dataset.path = file.path;
        const st = element('span', `git-graph-file-status${file.status === 'D' ? ' deleted' : ''}`, file.status);
        fileRow.append(st, element('span', '', file.oldPath ? `${file.oldPath} → ${file.path}` : file.path));
        fileRow.addEventListener('dblclick', () => void showGitCommit(commit));
        fileRow.addEventListener('contextmenu', (event) => {
          event.preventDefault();
          event.stopPropagation();
          showContextMenu(event.clientX, event.clientY, [
            file.status === 'D' ? null : { label: t('inspector.openFile', null, 'Abrir archivo'), icon: 'file', onSelect: () => void openFileEditor(file.path) },
            file.status === 'D' ? null : { label: t('inspector.revealInTree', null, 'Revelar en Explorador'), icon: 'tree', onSelect: () => void openInTree(file.path) },
            null,
            { label: t('inspector.copyPath', null, 'Copiar ruta'), icon: 'copy', onSelect: () => void copyEditorPath(editorAbsolutePath(file.path)) },
            { label: t('inspector.copyRelPath', null, 'Copiar ruta relativa'), icon: 'copy', onSelect: () => void copyEditorPath(file.path) },
            null,
            { label: t('git.viewCommitDiff', null, 'Ver diff del commit'), icon: 'diff', onSelect: () => void showGitCommit(commit) },
          ]);
        });
        filesEl.append(fileRow);
      }
    })
    .catch((error) => filesEl.replaceChildren(element('span', 'git-graph-empty', error.message)))
    .finally(() => S.gitGraphFileRequests.delete(commit.hash));
  S.gitGraphFileRequests.set(commit.hash, request);
  return request;
}

function graphBranchRefs(commit) {
  return (commit.refs || [])
    .map((ref) => String(ref || '').replace(/^HEAD -> /, '').replace(/^refs\/heads\//, ''))
    .filter((ref) => ref && ref !== 'HEAD');
}

function showGitGraphCommitMenu(commit, event) {
  showContextMenu(event.clientX, event.clientY, [
    { label: t('git.viewCommitDiff', null, 'Ver cambios del commit'), icon: 'diff', onSelect: () => void showGitCommit(commit) },
    { label: t('git.copyHash', null, 'Copiar hash completo'), icon: 'copy', onSelect: () => void copyText(commit.hash, event.target) },
  ]);
}

export async function renderGitGraph() {
  const panel = $('#git-graph-panel');
  const list = $('#git-graph-list');
  const count = $('#git-graph-count');
  if (!panel || !list || !S.gitState?.isRepo) return;
  const request = ++S.gitGraphRequest;
  if (!list.children.length) list.append(element('div', 'git-graph-empty', t('git.loadingHistory', null, 'Cargando historial…')));
  try {
    const res = await api(`/api/workspace/git/log?limit=${encodeURIComponent(S.gitGraphLimit)}`);
    const commits = Array.isArray(res) ? res : (Array.isArray(res?.commits) ? res.commits : []);
    if (request !== S.gitGraphRequest) return;
    if (count) count.textContent = tPlural('git.commitsCount', commits.length, {}, `${commits.length} commits`);
    list.replaceChildren();
    if (!commits.length) {
      list.append(element('div', 'git-graph-empty', t('git.noCommits', null, 'Este repositorio aún no tiene commits locales.')));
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
        const isOpen = S.gitGraphExpanded.has(row.commit.hash);
        if (isOpen) {
          S.gitGraphExpanded.delete(row.commit.hash);
          item.classList.remove('expanded');
          item.querySelector('.git-graph-files')?.remove();
          return;
        }
        S.gitGraphExpanded.add(row.commit.hash);
        item.classList.add('expanded');
        const files = element('div', 'git-graph-files');
        files.append(element('span', 'git-graph-empty', t('common.loading')));
        item.append(files);
        void loadGitCommitFiles(row.commit, files);
      });
      item.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        showGitGraphCommitMenu(row.commit, event);
      });
      const laneBox = element('div', 'git-graph-lanes');
      laneBox.append(gitGraphConnections(row));
      const width = Math.max(1, row.lanes.length);
      for (let l = 0; l < width; l += 1) {
        const line = element('span', `git-graph-lane${row.merge ? ' merge' : ''}`);
        line.style.left = `${12 + l * 16}px`;
        laneBox.append(line);
      }
      const node = element('span', `git-graph-node${row.merge ? ' merge' : ''}`);
      node.style.left = `${12 + row.lane * 16}px`;
      laneBox.append(node);
      item.append(laneBox);

      const copy = element('div', 'git-graph-copy');
      copy.append(element('span', 'git-graph-subject', row.commit.subject || '(sin mensaje)'));
      const meta = element('div', 'git-graph-meta');
      meta.append(element('span', 'git-graph-hash', row.commit.shortHash), element('span', '', row.commit.date?.slice(0, 10) || ''));
      const refList = element('span', 'git-graph-refs');
      for (const ref of graphBranchRefs(row.commit)) refList.append(element('span', 'git-graph-ref', ref));
      meta.append(refList);
      copy.append(meta);
      item.append(copy);
      list.append(item);

      if (expanded) {
        const files = element('div', 'git-graph-files');
        files.append(element('span', 'git-graph-empty', t('common.loading')));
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
