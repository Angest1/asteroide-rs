/** Change tracking views (SRP: diffs, timeline and terminals of a turn only). */
import { S } from './state.js';
import { api, post } from './api.js';
import { scrollObservabilityTo } from './chat-view.js';
import { scheduleRender } from './messages-view.js';
import { gated, safeSignature, safely } from './render.js';
import { activeDrawerPane, autoSelectDrawerTab, setSidebarView } from './shell.js';
import { createTerminalItem, terminalId } from './terminals-view.js';
import { renderSidebarTree, scheduleLiveRefresh, setTreeChangedOnly, sidebarTreeSignature } from './tree-view.js';
import { showNotice } from './ui.js';
import { createDiffCodeViewer, diffPredominant } from './diff-viewer.js';
import { $, button, element, icon } from './dom.js';
import { time } from './format.js';

export function resetTurnObservability() {
  S.userManuallyChangedTab = false;
  S.userManuallyChangedSidebarView = false;
  S.sidebarAutoSwitchKey = '';
  S.userManipulatedAccordion = false;
  S.observabilityAutoFollow = false;
  S.observabilityActiveFilePath = null;
  S.userExpandedFilePaths.clear();
  S.autoExpandedPath = null;
  S.followObservability = true;
}

/* ---------- session memory (a reload keeps your place; a hard refresh starts over) ---------- */

export function updateChangesBadge(count) {
  const badge = $('#changes-tab-count');
  if (!badge) return;
  const num = Number(count) || 0;
  badge.textContent = num > 99 ? '99+' : String(num);
  badge.classList.toggle('hidden', num <= 0);
}

/** Absolute path of a changed file: workspace root joined with the workspace-relative path. */

export function absoluteChangePath(file) {
  const base = S.selectedTask?.workspacePath || S.state?.config?.workspaceRoot || S.state?.workspacePath || '';
  const relative = String(file?.path || '').replaceAll('\\', '/');
  if (!base) return relative;
  return `${String(base).replace(/[\\/]+$/, '').replaceAll('\\', '/')}/${relative}`;
}

export function createFileAccordion(file, isOpen) {
  const details = element('details', 'file-change-accordion');
  details.dataset.path = file.path;
  details.dataset.predominant = diffPredominant(file);
  if (isOpen) { details.dataset.programmatic = '1'; details.open = true; }

  const summary = element('summary', 'file-change-summary');
  const left = element('div', 'file-change-left');

  const pathGroup = element('div', 'file-path-group');
  const lastSlash = file.path.lastIndexOf('/');
  const dir = lastSlash >= 0 ? file.path.slice(0, lastSlash + 1) : '';
  const name = lastSlash >= 0 ? file.path.slice(lastSlash + 1) : file.path;
  if (dir) pathGroup.append(element('span', 'file-dir-text', dir));
  pathGroup.append(element('span', 'file-name-text', name));
  const absPath = element('span', 'file-abs-path', absoluteChangePath(file));
  absPath.title = absPath.textContent;
  pathGroup.append(absPath);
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

  if (file.agentId) {
    right.append(element('span', 'change-attribution-pill', S.AGENT_SHORT[file.agentId] || file.agentId));
  }

  const chevron = icon('chevron-down', 'file-change-chevron');
  right.append(chevron);
  summary.append(left, right);
  details.append(summary);

  const body = element('div', 'file-change-body');
  const toolbar = element('div', 'file-diff-toolbar');
  const fullPath = element('span', 'file-diff-path-full', file.path);
  fullPath.title = file.path;

  const actions = element('div', 'file-diff-actions');
  const openBtn = button([icon('external-link', 'ui-icon'), ' Abrir'], 'open-file-tree', 'small-button', { path: file.path });
  openBtn.title = 'Abrir el archivo en el editor y mostrarlo en el árbol';

  const copyPathBtn = button([icon('link', 'ui-icon'), ' Ruta'], 'copy-change-path', 'small-button', { path: file.path });
  copyPathBtn.title = 'Copiar ruta del archivo';

  const copyDiffBtn = button([icon('copy', 'ui-icon'), ' Diff'], 'copy-change-diff', 'small-button', { path: file.path });
  copyDiffBtn.title = 'Copiar diff unificado';

  actions.append(openBtn, copyPathBtn, copyDiffBtn);
  toolbar.append(fullPath, actions);
  body.append(toolbar);

  body.append(createDiffCodeViewer(file));
  details.append(body);

  details.addEventListener('toggle', (event) => {
    if (event.target !== details) return;
    if (details.dataset.programmatic) { delete details.dataset.programmatic; return; }
    if (details.open) {
      S.userExpandedFilePaths.add(file.path);
    } else {
      S.userExpandedFilePaths.delete(file.path);
    }
    if (event.isTrusted) {
      S.userManipulatedAccordion = true;
    }
  });

  return details;
}

export function renderChangesView() {
  const files = S.taskChanges.files || [];
  updateChangesBadge(files.length);
  renderChangesInto('#changes-list', '#changes-empty', '#changes-summary-pill', files);
  renderObservabilityTimeline();
  safely('sidebar-tree', () => gated('sidebar-tree', safeSignature(sidebarTreeSignature), renderSidebarTree));
}

/** Only the most recently changed file (the active one) is expanded; the rest close automatically. */

export function isChangeFileOpen(file) {
  return !!S.observabilityActiveFilePath && file.path === S.observabilityActiveFilePath;
}

export function renderChangesInto(listSelector, emptySelector, pillSelector, files) {
  const list = $(listSelector);
  if (!list) return;
  const empty = $(emptySelector);
  const summaryPill = $(pillSelector);
  let nodes = S.changesViewNodesByList.get(listSelector);
  if (!nodes) { nodes = new Map(); S.changesViewNodesByList.set(listSelector, nodes); }

  if (!files.length) {
    list.replaceChildren();
    nodes.clear();
    empty?.classList.remove('hidden');
    if (summaryPill) {
      summaryPill.classList.add('hidden');
      summaryPill.replaceChildren();
    }
    return;
  }

  empty?.classList.add('hidden');
  if (summaryPill) {
    const sum = S.taskChanges.summary;
    const totalAdds = sum?.totalAdditions ?? files.reduce((acc, f) => acc + (f.additions || 0), 0);
    const totalDels = sum?.totalDeletions ?? files.reduce((acc, f) => acc + (f.deletions || 0), 0);
    summaryPill.replaceChildren();
    if (totalAdds > 0) summaryPill.append(element('span', 'stat-add', `+${totalAdds}`));
    if (totalDels > 0) summaryPill.append(element('span', 'stat-del', `-${totalDels}`));
    if (totalAdds === 0 && totalDels === 0) summaryPill.append(element('span', 'stat-neutral', '0 diff'));
    summaryPill.classList.remove('hidden');
  }

  const seenPaths = new Set();
  let previousNode = null;
  for (const file of [...files].reverse()) {
    seenPaths.add(file.path);
    const isOpen = isChangeFileOpen(file, files);
    const sig = `${file.path}:${file.lastUpdated}:${file.additions}:${file.deletions}:${file.latestDiff?.length ?? 0}:${file.status}:${file.agentId || ''}`;
    let entry = nodes.get(file.path);
    if (!entry || entry.signature !== sig) {
      const node = createFileAccordion(file, isOpen);
      if (entry) entry.node.replaceWith(node);
      entry = { node, signature: sig };
      nodes.set(file.path, entry);
    } else if (entry.node.open !== isOpen) {
      entry.node.dataset.programmatic = '1';
      entry.node.open = isOpen;
    }
    if (previousNode) {
      if (previousNode.nextSibling !== entry.node) previousNode.after(entry.node);
    } else if (list.firstElementChild !== entry.node) {
      list.prepend(entry.node);
    }
    previousNode = entry.node;
  }

  for (const [pathKey, entry] of [...nodes]) {
    if (!seenPaths.has(pathKey)) {
      entry.node.remove();
      nodes.delete(pathKey);
    }
  }
}

export function renderObservabilityTimeline() {
  const list = $('#obs-timeline');
  if (!list) return;
  const files = S.taskChanges.files || [];
  const terminals = S.taskTerminals || [];
  updateObservabilitySummaryPill(files);
  const badge = $('#observability-tab-count');
  if (badge) {
    const total = files.length + terminals.length;
    badge.textContent = total > 99 ? '99+' : String(total);
    badge.classList.toggle('hidden', total <= 0);
  }

  const items = [
    ...files.map((file) => ({
      id: `change:${file.path}`,
      kind: 'change',
      time: Date.parse(file.lastUpdated || '') || 0,
      signature: `c:${file.lastUpdated}:${file.additions}:${file.deletions}:${file.latestDiff?.length ?? 0}:${file.status}:${file.agentId || ''}`,
      file,
    })),
    ...terminals.map((proc) => ({
      id: `terminal:${terminalId(proc)}`,
      kind: 'terminal',
      time: Date.parse(proc.startedAt || '') || 0,
      signature: `t:${proc.status}:${proc.exitCode ?? ''}:${proc.command || ''}`,
      proc,
    })),
  ].sort((a, b) => b.time - a.time);

  const empty = $('#obs-timeline-empty');
  if (!items.length) {
    list.replaceChildren();
    S.obsTimelineNodes.clear();
    empty?.classList.remove('hidden');
    return;
  }
  empty?.classList.add('hidden');

  const seen = new Set();
  let previous = null;
  for (const item of items) {
    seen.add(item.id);
    const wantOpen = item.kind === 'change'
      ? isChangeFileOpen(item.file, files)
      : (S.openTerminals.has(terminalId(item.proc)) || item.proc.status === 'running');
    let entry = S.obsTimelineNodes.get(item.id);
    if (!entry || entry.signature !== item.signature) {
      const node = item.kind === 'change'
        ? createFileAccordion(item.file, wantOpen)
        : createTerminalItem(item.proc);
      if (entry) entry.node.replaceWith(node);
      entry = { node, signature: item.signature };
      S.obsTimelineNodes.set(item.id, entry);
    } else if (entry.node.open !== wantOpen) {
      entry.node.dataset.programmatic = '1';
      entry.node.open = wantOpen;
    }
    if (previous) {
      if (previous.nextSibling !== entry.node) previous.after(entry.node);
    } else if (list.firstElementChild !== entry.node) {
      list.prepend(entry.node);
    }
    previous = entry.node;
  }
  for (const [id, entry] of [...S.obsTimelineNodes]) {
    if (!seen.has(id)) { entry.node.remove(); S.obsTimelineNodes.delete(id); }
  }
}

export function updateObservabilitySummaryPill(files) {
  const pill = $('#obs-summary-pill');
  if (!pill) return;
  if (!files.length) {
    pill.classList.add('hidden');
    pill.replaceChildren();
    return;
  }
  const sum = S.taskChanges.summary;
  const totalAdds = sum?.totalAdditions ?? files.reduce((acc, f) => acc + (f.additions || 0), 0);
  const totalDels = sum?.totalDeletions ?? files.reduce((acc, f) => acc + (f.deletions || 0), 0);
  pill.replaceChildren();
  if (totalAdds > 0) pill.append(element('span', 'stat-add', `+${totalAdds}`));
  if (totalDels > 0) pill.append(element('span', 'stat-del', `-${totalDels}`));
  if (totalAdds === 0 && totalDels === 0) pill.append(element('span', 'stat-neutral', '0 diff'));
  pill.classList.remove('hidden');
}

export function changedFile(previousFiles, nextFiles) {
  const previousByPath = new Map((previousFiles || []).map((file) => [file.path, file]));
  const modified = [...nextFiles].filter((file) => {
    const previous = previousByPath.get(file.path);
    if (!previous) return true;
    return previous.lastUpdated !== file.lastUpdated
      || previous.latestDiff !== file.latestDiff
      || previous.additions !== file.additions
      || previous.deletions !== file.deletions
      || previous.status !== file.status;
  });
  if (!modified.length) return null;
  return modified.sort((left, right) => String(right.lastUpdated || '').localeCompare(String(left.lastUpdated || '')))[0] || modified[0];
}

export function openChangesFile(filePath) {
  S.observabilityActiveFilePath = filePath || null;
  S.userManipulatedAccordion = false;
  S.userExpandedFilePaths.clear();
  if (filePath) S.userExpandedFilePaths.add(filePath);
  S.autoExpandedPath = filePath || null;
  autoSelectDrawerTab('changes');
  renderChangesView();
  if (filePath) {
    requestAnimationFrame(() => {
      const el = document.querySelector(`.file-change-accordion[data-path="${CSS.escape(filePath)}"]`);
      if (el) {
        el.open = true;
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.classList.remove('diff-target-highlight');
        void el.offsetWidth;
        el.classList.add('diff-target-highlight');
        setTimeout(() => el.classList.remove('diff-target-highlight'), 2600);
      }
    });
  }
}

export async function loadTaskChanges(taskId, force = false) {
  if (!taskId) return;
  try {
    const result = await api(`/api/tasks/${encodeURIComponent(taskId)}/changes`);
    S.taskChanges = {
      files: result.files || [],
      summary: result.summary || null,
    };
    if (Array.isArray(result.turns) && result.turns.length) {
      S.changeTurns[taskId] = S.changeTurns[taskId] || {};
      for (const entry of result.turns) {
        if (entry && typeof entry.turn === 'number' && entry.summary) S.changeTurns[taskId][entry.turn] = entry.summary.files || [];
      }
    }
    S.changesLoaded = true;
    renderChangesView();
    scheduleRender();
  } catch (error) {
    console.debug('Failed to load task changes:', error);
  }
}

export async function showChanges(force = false) {
  if (S.selectedTaskId && (!S.changesLoaded || force)) {
    await loadTaskChanges(S.selectedTaskId, force);
  } else {
    renderChangesView();
  }
}

export function onChangesEvent(eventData) {
  if (!S.selectedTask || eventData.taskId !== S.selectedTask.id) return;
  S.lastEventAt = Date.now();
  const summary = eventData.summary;
  if (!summary) return;
  const previousFiles = S.taskChanges.files || [];
  const nextFiles = summary.files || [];
  const editedFile = changedFile(previousFiles, nextFiles);
  S.taskChanges = {
    files: nextFiles,
    summary,
  };
  S.changesLoaded = true;
  // Keep this turn's diff for the transcript; clone file objects so later turns don't mutate older snapshots.
  const turn = eventData.turn ?? S.selectedTask.turn ?? 1;
  S.changeTurns[S.selectedTask.id] = S.changeTurns[S.selectedTask.id] || {};
  if (nextFiles.length) {
    S.changeTurns[S.selectedTask.id][turn] = nextFiles.map((file) => ({ ...file }));
  } else if (!S.changeTurns[S.selectedTask.id][turn]) {
    S.changeTurns[S.selectedTask.id][turn] = [];
  }

  if (editedFile) {
    S.observabilityActiveFilePath = editedFile.path;
    S.observabilityAutoFollow = true;
    S.userManipulatedAccordion = false;
    // First edit of the turn: show it in the explorer with the changed-only
    // filter, unless the user already took over the drawer or the sidebar.
    const turnKey = `${S.selectedTask.id}:${S.selectedTask.turn ?? 1}`;
    if (S.sidebarAutoSwitchKey !== turnKey && !S.userManuallyChangedTab && !S.userManuallyChangedSidebarView) {
      S.sidebarAutoSwitchKey = turnKey;
      setTreeChangedOnly(true);
      setSidebarView('tree');
    }
  }
  renderChangesView();
  if (editedFile) {
    const pane = activeDrawerPane();
    const el = pane?.querySelector(`.file-change-accordion[data-path="${CSS.escape(editedFile.path)}"]`);
    scrollObservabilityTo(el);
  }
  scheduleLiveRefresh(nextFiles.map((file) => file.path));
  scheduleRender();
}

/* ---------- observability: terminals ---------- */

export function createInlineFileAccordion(file, parentKey) {
  const fileKey = `${parentKey}:${file.path}`;
  const details = element('details', 'inline-file-accordion');
  details.dataset.path = file.path;
  details.dataset.predominant = diffPredominant(file);
  if (S.openNestedDiffs.has(fileKey)) { details.dataset.programmatic = '1'; details.open = true; }

  const summary = element('summary', 'inline-file-summary');
  const left = element('div', 'inline-file-left');
  left.append(element('span', 'inline-file-path', file.path));
  const absPath = element('span', 'file-abs-path', absoluteChangePath(file));
  absPath.title = absPath.textContent;
  left.append(absPath);

  const right = element('div', 'inline-file-right');
  const stats = element('div', 'change-stats');
  if (file.additions > 0 || file.deletions > 0) {
    if (file.additions > 0) stats.append(element('span', 'stat-add', `+${file.additions}`));
    if (file.deletions > 0) stats.append(element('span', 'stat-del', `-${file.deletions}`));
  } else {
    stats.append(element('span', 'stat-neutral', '0'));
  }
  const chevron = icon('chevron-down', 'inline-file-chevron');
  right.append(stats, chevron);
  summary.append(left, right);
  details.append(summary);

  const body = element('div', 'inline-file-body');
  const toolbar = element('div', 'inline-file-toolbar');
  const toolbarPath = element('span', 'inline-file-toolbar-path', file.path);
  toolbarPath.title = file.path;

  const actions = element('div', 'inline-file-actions');
  const openBtn = button([icon('external-link', 'ui-icon'), ' Abrir'], 'open-file-tree', 'small-button', { path: file.path });
  openBtn.title = 'Abrir el archivo en el editor y mostrarlo en el árbol';

  const copyPathBtn = button([icon('link', 'ui-icon'), ' Ruta'], 'copy-change-path', 'small-button', { path: file.path });
  copyPathBtn.title = 'Copiar ruta del archivo';

  const copyDiffBtn = button([icon('copy', 'ui-icon'), ' Diff'], 'copy-change-diff', 'small-button', { path: file.path });
  copyDiffBtn.title = 'Copiar diff unificado';

  actions.append(openBtn, copyPathBtn, copyDiffBtn);
  toolbar.append(toolbarPath, actions);
  body.append(toolbar);

  body.append(createDiffCodeViewer(file));
  details.append(body);

  details.addEventListener('toggle', (event) => {
    if (event.target !== details) return;
    if (details.dataset.programmatic) { delete details.dataset.programmatic; return; }
    if (details.open) {
      S.openNestedDiffs.add(fileKey);
      requestAnimationFrame(() => {
        setTimeout(() => {
          if (!details.open) return;
          const root = details.closest('.messages') || $('#messages');
          if (!root) return;
          const rootRect = root.getBoundingClientRect();
          const detailsRect = details.getBoundingClientRect();
          const composerZone = document.querySelector('.composer-zone');
          const composerTop = composerZone ? composerZone.getBoundingClientRect().top : window.innerHeight;
          const bottomLimit = Math.min(rootRect.bottom, composerTop - 8, window.innerHeight - 16);
          if (detailsRect.bottom > bottomLimit) {
            const overflow = detailsRect.bottom - bottomLimit + 20;
            root.scrollBy({ top: overflow, behavior: 'smooth' });
          }
        }, 340);
      });
    } else {
      S.openNestedDiffs.delete(fileKey);
    }
  });

  return details;
}

/* Inline Compact Collapsible Git Diff Preview in Chat Message (3-Step Hierarchy) */

export function inlineDiffPreviewCard(files, key = '') {
  if (!files || !files.length) return null;
  const card = element('details', 'inline-diff-card');
  const cardKey = key || `diff:${files.map((f) => f.path).join(',')}`;
  const totalAdds = files.reduce((acc, f) => acc + (f.additions || 0), 0);
  const totalDels = files.reduce((acc, f) => acc + (f.deletions || 0), 0);
  card.dataset.predominant = totalAdds > totalDels ? 'add' : (totalDels > totalAdds ? 'del' : 'neutral');
  card.addEventListener('toggle', () => {
    if (card.open) {
      S.openDiffCards.add(cardKey);
      requestAnimationFrame(() => {
        setTimeout(() => {
          if (!card.open) return;
          const root = card.closest('.messages') || $('#messages');
          if (!root) return;
          const rootRect = root.getBoundingClientRect();
          const cardRect = card.getBoundingClientRect();
          const composerZone = document.querySelector('.composer-zone');
          const composerTop = composerZone ? composerZone.getBoundingClientRect().top : window.innerHeight;
          const bottomLimit = Math.min(rootRect.bottom, composerTop - 8, window.innerHeight - 16);
          if (cardRect.bottom > bottomLimit) {
            const overflow = cardRect.bottom - bottomLimit + 24;
            root.scrollBy({ top: overflow, behavior: 'smooth' });
          }
        }, 340);
      });
    } else {
      S.openDiffCards.delete(cardKey);
    }
  });

  const summary = element('summary', 'inline-diff-summary');
  const left = element('div', 'inline-diff-summary-left');
  left.append(element('span', 'inline-diff-bullet', '•'));
  left.append(icon('code-compare', 'ui-icon'));
  left.append(element('span', 'inline-diff-summary-title', `${files.length} archivo${files.length === 1 ? '' : 's'} modificado${files.length === 1 ? '' : 's'}`));

  const right = element('div', 'inline-diff-summary-right');
  const headerStats = element('span', 'change-stats');
  if (totalAdds > 0) headerStats.append(element('span', 'stat-add', `+${totalAdds}`));
  if (totalDels > 0) headerStats.append(element('span', 'stat-del', ` -${totalDels}`));
  right.append(headerStats, icon('chevron-down', 'inline-diff-chevron'));

  summary.append(left, right);
  card.append(summary);

  const body = element('div', 'inline-diff-body');
  const maxDisplay = 25;
  const displayedFiles = files.slice(0, maxDisplay);

  for (const file of displayedFiles) {
    body.append(createInlineFileAccordion(file, cardKey));
  }

  if (files.length > maxDisplay) {
    const remaining = files.length - maxDisplay;
    const footerBtn = button(
      [icon('arrow-right'), ` Ver los ${remaining} archivos restantes en Cambios`],
      'open-changes-file',
      'small-button inline-diff-footer-btn',
      { path: files[maxDisplay]?.path || '' },
    );
    body.append(footerBtn);
  }

  card.append(body);
  return card;
}

/* ---------- metrics dashboard ---------- */

export async function refreshChangesNow(btn) {
  if (!S.selectedTask) return;
  if (btn) btn.disabled = true;
  try {
    S.userManipulatedAccordion = false;
    await post(`/api/tasks/${encodeURIComponent(S.selectedTask.id)}/changes-refresh`);
    await loadTaskChanges(S.selectedTask.id, true);
    showNotice('Cambios de archivos actualizados.');
  } catch (err) {
    showNotice(err.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}
