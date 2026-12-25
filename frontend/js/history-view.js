/** Conversation history list (SRP: task rows only). */
import { S } from './state.js';
import { renderStatusSummary, statusInfo } from './tasks-view.js';
import { $, button, element, icon } from './dom.js';
import { statusClass, workspaceLabel } from './format.js';

export function visibleTasks() {
  const showArchived = $('#show-archived').checked;
  const needle = S.searchTerm.trim().toLowerCase();
  return (S.state?.tasks || [])
    .filter((task) => S.statusFilter === 'all' || (S.statusFilter === 'active' ? S.ACTIVE_STATUSES.includes(task.status) : ['failed', 'blocked', 'interrupted'].includes(task.status)))
    .filter((task) => showArchived || !task.archived || task.id === S.selectedTaskId)
    .filter((task) => !needle || `${task.title} ${task.prompt}`.toLowerCase().includes(needle))
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
}

/** Which project groups the user has expanded/collapsed by hand; unset groups follow the selection. */

export function historyItemSignature(task) {
  // Deliberately excludes `updatedAt`/selection: those are patched in place so a running chat never rebuilds the row.
  return [task.status, task.archived ? 1 : 0, task.title || task.prompt, task.mode ?? 'pipeline'].join('|');
}

export function historyItem(task) {
  const item = element('div', `history-item${task.id === S.selectedTaskId ? ' selected' : ''}${task.archived ? ' archived' : ''}`);
  item.dataset.action = 'select-task'; item.dataset.task = task.id; item.tabIndex = 0; item.setAttribute('role', 'button');
  const info = statusInfo(task);
  // IDE-style row: one title line and a single status dot. Everything else is on hover/tooltip.
  const dot = element('span', `status-dot ${statusClass(task.status)}`); dot.title = info.title;
  const copy = element('span', 'history-copy');
  copy.append(element('strong', 'history-title', task.title || task.prompt));
  const actions = element('span', 'history-actions');
  actions.append(button(icon('edit'), 'rename-task', 'history-action', { task: task.id }));
  actions.firstChild.title = 'Renombrar'; actions.firstChild.setAttribute('aria-label', 'Renombrar conversación');
  const archive = button(icon(task.archived ? 'undo' : 'archive'), 'archive-task', 'history-action', { task: task.id, archived: task.archived ? 'false' : 'true' });
  archive.title = task.archived ? 'Restaurar' : 'Archivar'; archive.setAttribute('aria-label', archive.title);
  actions.append(archive);
  item.append(dot, copy, actions);
  item.title = `${info.label} · ${task.workspacePath}`;
  return item;
}

export function renderHistory() {
  const root = $('#history');
  const tasks = visibleTasks();
  renderStatusSummary();
  if (!tasks.length) {
    const message = S.searchTerm || S.statusFilter !== 'all' ? 'Sin resultados con estos filtros.' : 'Aún no hay conversaciones.';
    if (S.historyGroupNodes.size || S.historyItemNodes.size || !root.querySelector(':scope > .empty-copy')) {
      root.replaceChildren(element('p', 'empty-copy', message));
      S.historyGroupNodes.clear(); S.historyItemNodes.clear();
    }
    return;
  }
  const empty = root.querySelector(':scope > .empty-copy');
  if (empty) empty.remove();

  // Group tasks by project path
  const byProject = new Map();
  for (const task of tasks) {
    const key = String(task.workspacePath).toLowerCase();
    const group = byProject.get(key) ?? { path: task.workspacePath, items: [] };
    group.items.push(task);
    byProject.set(key, group);
  }
  const groups = [...byProject.entries()].sort((left, right) => String(right[1].items[0]?.updatedAt ?? '').localeCompare(String(left[1].items[0]?.updatedAt ?? '')));

  // Ensure sections exist in order: Projects, then Recents
  let projectsSec = root.querySelector('.history-section.projects-section');
  if (!projectsSec) {
    projectsSec = element('div', 'history-section projects-section');
    const header = element('div', 'history-section-header');
    header.append(element('span', '', 'Proyectos'));
    projectsSec.append(header);
    root.append(projectsSec);
  }
  const projCount = projectsSec.querySelector('.history-section-count');
  if (projCount) projCount.textContent = String(groups.length);

  let recentsSec = root.querySelector('.history-section.recents-section');
  if (!recentsSec) {
    recentsSec = element('div', 'history-section recents-section');
    const header = element('div', 'history-section-header');
    header.append(element('span', '', 'Más recientes'));
    recentsSec.append(header);
    root.append(recentsSec);
  }

  const seenGroups = new Set();
  const seenItems = new Set();
  let previousGroup = projectsSec.querySelector('.history-section-header');

  for (const [key, group] of groups) {
    seenGroups.add(key);
    let entry = S.historyGroupNodes.get(key);
    if (!entry) {
      const details = element('details', 'history-project');
      const summary = element('summary', 'history-project-summary');
      const titles = element('span', 'history-project-titles');
      const name = element('span', 'history-project-name');
      const count = element('span', 'history-project-count');
      titles.append(name);
      summary.append(icon('folder', 'mini-folder'), titles, count);
      details.append(summary);
      details.addEventListener('toggle', () => {
        if (details.dataset.programmatic) { delete details.dataset.programmatic; return; }
        if (details.open) S.openProjects.add(key);
        else S.openProjects.delete(key);
      });
      entry = { details, summary, name, count };
      S.historyGroupNodes.set(key, entry);
    }
    entry.summary.title = group.path;
    entry.name.textContent = workspaceLabel(group.path);
    entry.count.textContent = String(group.items.length);
    const shouldOpen = S.openProjects.has(key);
    if (entry.details.open !== shouldOpen) { entry.details.dataset.programmatic = '1'; entry.details.open = shouldOpen; }
    if (previousGroup.nextSibling !== entry.details) {
      previousGroup.after(entry.details);
    }
    let previousItem = entry.details.querySelector('summary');
    for (const task of group.items) {
      const itemKey = `project:${key}:${task.id}`;
      seenItems.add(itemKey);
      const signature = historyItemSignature(task);
      let item = S.historyItemNodes.get(itemKey);
      if (!item || item.signature !== signature) {
        const node = historyItem(task);
        if (item) item.node.replaceWith(node); else previousItem.after(node);
        item = { node, signature };
        S.historyItemNodes.set(itemKey, item);
      } else {
        if (previousItem.nextSibling !== item.node) previousItem.after(item.node);
        // Patch the selection without touching DOM structure.
        item.node.classList.toggle('selected', task.id === S.selectedTaskId);
      }
      previousItem = item.node;
    }
    previousGroup = entry.details;
  }

  // Recent chats across all projects, newest first: the whole list, so it reaches the end of the sidebar.
  const recentTasks = tasks;
  const recentsCount = recentsSec.querySelector('.history-section-count');
  if (recentsCount) recentsCount.textContent = String(recentTasks.length);
  let previousRecent = recentsSec.querySelector('.history-section-header');

  for (const task of recentTasks) {
    const itemKey = `recent:${task.id}`;
    seenItems.add(itemKey);
    const signature = `${historyItemSignature(task)}|${task.workspacePath}`;
    let item = S.historyItemNodes.get(itemKey);
    if (!item || item.signature !== signature) {
      const node = historyItem(task);
      if (item) item.node.replaceWith(node); else previousRecent.after(node);
      item = { node, signature };
      S.historyItemNodes.set(itemKey, item);
    } else {
      if (previousRecent.nextSibling !== item.node) previousRecent.after(item.node);
      item.node.classList.toggle('selected', task.id === S.selectedTaskId);
    }
    previousRecent = item.node;
  }

  for (const [key, item] of [...S.historyItemNodes]) if (!seenItems.has(key)) { item.node.remove(); S.historyItemNodes.delete(key); }
  for (const [key, entry] of [...S.historyGroupNodes]) if (!seenGroups.has(key)) { entry.details.remove(); S.historyGroupNodes.delete(key); }
}

/* ---------- sidebar: project file tree ---------- */

// The sidebar shows the conversation list, the project file tree, or the Git panel. The tree loads lazily, one
// folder per request (so a large repo never pays for a full walk); changed files are highlighted with their stats.
// The view is intentionally not persisted: a reload (or going home) always returns to the conversation list.
