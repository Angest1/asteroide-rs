/** Live read-only file changes drawer tab (Git diff + Radar touched-file attribution, D-045). */
import { S, currentWorkspace } from './state.js';
import { api } from './api.js';
import { openFileEditor, openInTree } from './editor-view.js';
import { createDiffCodeViewer, diffPredominant } from './diff-viewer.js';
import { $, button, element, icon } from './dom.js';
import { t } from './i18n.js';
import { copyText, showNotice } from './ui.js';

export function updateChangesBadge(count) {
  const badge = $('#changes-tab-count');
  if (!badge) return;
  const num = Number(count) || 0;
  badge.textContent = num > 99 ? '99+' : String(num);
  badge.classList.toggle('hidden', num <= 0);
}

export function absoluteChangePath(file, base = currentWorkspace()) {
  const rel = String(file?.path || '').replaceAll('\\', '/');
  if (!base) return rel;
  // Windows gives some folders with the prefix of long paths, which is no part of their name.
  return `${base.replace(/^\\\\\?\\/, '').replace(/[\\/]+$/, '').replaceAll('\\', '/')}/${rel}`;
}

export function createFileAccordion(file, isOpen = false, { onOpenFile = null, base = currentWorkspace() } = {}) {
  const details = element('details', 'file-change-accordion');
  details.dataset.path = file.path;
  details.dataset.predominant = diffPredominant(file);
  if (isOpen) details.open = true;

  const summary = element('summary', 'file-change-summary');
  const left = element('div', 'file-change-left');
  const pathGroup = element('div', 'file-path-group');
  const slash = file.path.lastIndexOf('/');
  const dir = slash >= 0 ? file.path.slice(0, slash + 1) : '';
  const name = slash >= 0 ? file.path.slice(slash + 1) : file.path;
  if (dir) pathGroup.append(element('span', 'file-dir-text', dir));
  pathGroup.append(element('span', 'file-name-text', name));
  const abs = element('span', 'file-abs-path', absoluteChangePath(file, base));
  abs.title = abs.textContent;
  pathGroup.append(abs);
  left.append(pathGroup);

  const right = element('div', 'file-change-right');
  const stats = element('div', 'change-stats');
  if (file.additions > 0 || file.deletions > 0) {
    if (file.additions > 0) stats.append(element('span', 'stat-add', `+${file.additions}`));
    if (file.deletions > 0) stats.append(element('span', 'stat-del', `-${file.deletions}`));
  } else {
    stats.append(element('span', 'stat-neutral', '0'));
  }
  right.append(stats);
  if (file.provider) {
    right.append(element('span', 'change-attribution-pill', S.PROVIDER_NAMES[file.provider] || file.provider));
  }
  right.append(icon('chevron-down', 'file-change-chevron'));
  summary.append(left, right);
  details.append(summary);

  const body = element('div', 'file-change-body');
  const toolbar = element('div', 'file-diff-toolbar');
  toolbar.append(element('span', 'file-diff-path-full', file.path));

  const actions = element('div', 'file-diff-actions');
  const openBtn = button([icon('external-link', 'ui-icon'), ` ${t('common.open')}`], 'open-change-file', 'small-button', { path: file.path });
  // As properties, so a list updated in place gets the ones of the new diff (`radar-morph.js`).
  openBtn.onclick = () => {
    if (onOpenFile) {
      onOpenFile(file.path);
    } else {
      void openFileEditor(file.path);
      void openInTree(file.path);
    }
  };
  const copyPathBtn = button([icon('link', 'ui-icon'), ` ${t('common.copyPath')}`], 'copy-change-path', 'small-button', { path: file.path });
  copyPathBtn.onclick = (e) => void copyText(absoluteChangePath(file, base), e.currentTarget);
  const copyDiffBtn = button([icon('copy', 'ui-icon'), ' Diff'], 'copy-change-diff', 'small-button', { path: file.path });
  copyDiffBtn.onclick = (e) => void copyText(file.latestDiff || '', e.currentTarget);
  actions.append(openBtn, copyPathBtn, copyDiffBtn);
  toolbar.append(actions);
  body.append(toolbar, createDiffCodeViewer(file));
  details.append(body);

  details.addEventListener('toggle', () => {
    if (details.open) S.userExpandedFilePaths.add(file.path);
    else S.userExpandedFilePaths.delete(file.path);
  });
  return details;
}

export function renderChangesView() {
  const list = $('#changes-list');
  const empty = $('#changes-empty');
  const pill = $('#changes-summary-pill');
  if (!list) return;
  const files = S.workspaceChanges?.files || [];
  updateChangesBadge(files.length);

  if (!files.length) {
    list.replaceChildren();
    empty?.classList.remove('hidden');
    pill?.classList.add('hidden');
    return;
  }
  empty?.classList.add('hidden');
  if (pill) {
    pill.textContent = `${files.length} · +${S.workspaceChanges.totalAdditions || 0} / -${S.workspaceChanges.totalDeletions || 0}`;
    pill.classList.remove('hidden');
  }
  list.replaceChildren(...files.map((f) => createFileAccordion(f, S.userExpandedFilePaths.has(f.path))));
}

export async function showChanges() {
  try {
    const qs = S.selectedSessionId ? `?sessionId=${encodeURIComponent(S.selectedSessionId)}` : '';
    S.workspaceChanges = await api(`/api/workspace/changes${qs}`);
    renderChangesView();
  } catch (err) {
    showNotice(err.message, true);
  }
}
