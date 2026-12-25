/** Git actions (SRP: branches, commits, stash and sync commands only). */
import { S } from './state.js';
import { post } from './api.js';
import { reloadEditorTabs } from './editor-view.js';
import { gitGroups, gitTaskId, renderGitPanel } from './git-panel.js';
import { showContextMenu } from './tree-ops.js';
import { refreshTree } from './tree-view.js';
import { showNotice } from './ui.js';
import { confirmDialog, promptDialog } from './confirm.js';
import { $, button, element, icon } from './dom.js';

export function refreshGitIfVisible() {
  if (S.sidebarView !== 'git' && !(S.sidebarView === 'tree' && S.treeShowChangedOnly)) return;
  // Coalesce bursts (a refresh storms in on every file event while an agent
  // runs); explicit refreshes call renderGitPanel directly and stay immediate.
  if (S.gitRefreshTimer) return;
  S.gitRefreshTimer = setTimeout(() => { S.gitRefreshTimer = null; void renderGitPanel(true); }, 350);
}

export function setGitActionState(status) {
  const sync = $('#git-sync');
  const publish = $('#git-publish');
  const branch = $('#git-branch-actions');
  const more = $('#git-more');
  const commitOptions = $('#git-commit-options');
  const graph = $('#git-graph-toggle');
  const repo = !!status?.isRepo;
  if (sync) {
    sync.disabled = !repo || (!status.ahead && !status.behind && !status.upstream);
    sync.title = status?.behind ? `Sincronizar (${status.behind} entrante${status.behind === 1 ? '' : 's'})` : 'Sincronizar cambios';
  }
  if (publish) publish.classList.toggle('hidden', !repo || !!status.upstream || !status.branch);
  if (branch) branch.disabled = !repo;
  if (more) more.disabled = !repo;
  if (commitOptions) commitOptions.disabled = !repo;
  if (graph) graph.disabled = !repo;
}

export async function gitRefreshAfterAction(message = '') {
  if (message) showNotice(message);
  await renderGitPanel(true);
  refreshTree();
}

export async function gitCreateBranch() {
  const name = await promptDialog({
    eyebrow: 'RAMA', title: 'Crear nueva rama', label: 'Nombre de la rama',
    placeholder: 'feature/nueva-rama', confirmText: 'Crear rama', iconName: 'git',
    validate: (value) => value.trim() ? null : 'Escribe un nombre de rama.',
  });
  if (!name?.trim()) return;
  await post('/api/workspace/git/branch-create', { taskId: gitTaskId(), name: name.trim() });
  await gitRefreshAfterAction(`Rama creada: ${name.trim()}`);
}

export async function gitRenameBranch() {
  const current = S.gitState?.branch;
  if (!current || current === 'HEAD') { showNotice('No hay una rama local activa.', true); return; }
  const name = await promptDialog({
    eyebrow: 'RAMA', title: 'Renombrar rama', label: 'Nuevo nombre', value: current,
    confirmText: 'Renombrar', iconName: 'edit',
    validate: (value) => value.trim() ? null : 'Escribe un nombre de rama.',
  });
  if (!name?.trim() || name.trim() === current) return;
  await post('/api/workspace/git/branch-rename', { taskId: gitTaskId(), from: current, to: name.trim() });
  await gitRefreshAfterAction(`Rama renombrada: ${name.trim()}`);
}

export async function gitCheckoutBranch(branch) {
  if (!branch || branch === S.gitState?.branch) return;
  const ok = await confirmDialog({
    eyebrow: 'RAMA', title: '¿Cambiar de rama?', message: `Se cambiará a «${branch}».`,
    detail: 'Los cambios sin commitear pueden bloquear el cambio o acompañarte a la nueva rama.',
    confirmText: 'Cambiar', cancelText: 'Cancelar', variant: 'warning', iconName: 'git',
  });
  if (!ok) return;
  await post('/api/workspace/git/checkout', { taskId: gitTaskId(), branch });
  await reloadEditorTabs();
  await gitRefreshAfterAction(`Rama: ${branch}`);
}

export function showGitBranchMenu(event) {
  const branches = S.gitState?.isRepo ? [...new Set([S.gitState.branch, ...(S.gitState.branches || [])].filter(Boolean))] : [];
  showContextMenu(event.clientX, event.clientY, [
    { label: 'Crear nueva rama…', icon: 'plus', onSelect: () => void gitCreateBranch() },
    { label: 'Renombrar rama actual…', icon: 'edit', onSelect: () => void gitRenameBranch() },
    null,
    ...branches.map((branch) => ({ label: `${branch === S.gitState.branch ? '✓ ' : ''}${branch}`, icon: 'git', onSelect: () => void gitCheckoutBranch(branch) })),
  ]);
}

export async function gitCommitWithOptions(options = {}) {
  const message = $('#git-commit-message')?.value.trim() || '';
  if (!message && !options.amend) { showNotice('Escribe un mensaje de commit.', true); return; }
  if (options.amend && !message) {
    const ok = await confirmDialog({
      eyebrow: 'COMMIT', title: '¿Reutilizar el mensaje anterior?', message: 'Se modificará el último commit.',
      confirmText: 'Amend', cancelText: 'Cancelar', variant: 'warning', iconName: 'git',
    });
    if (!ok) return;
  }
  const stagedCount = gitGroups(S.gitState).staged.length;
  const ok = await confirmDialog({
    eyebrow: 'COMMIT', title: options.amend ? '¿Modificar último commit?' : '¿Crear commit?',
    message: options.all ? 'Se incluirán todos los cambios del proyecto.' : `${stagedCount} archivo(s) en el stage.`,
    detail: message || 'Se conservará el mensaje anterior.', confirmText: options.amend ? 'Amend' : 'Crear commit',
    cancelText: 'Cancelar', variant: 'accent', iconName: 'git',
  });
  if (!ok) return;
  const button = $('#git-commit');
  if (button) button.disabled = true;
  try {
    await post('/api/workspace/git/commit', { taskId: gitTaskId(), message, amend: !!options.amend, all: !!options.all });
    if (!options.amend && $('#git-commit-message')) $('#git-commit-message').value = '';
    await gitRefreshAfterAction(options.amend ? 'Commit modificado.' : 'Commit creado.');
  } catch (error) {
    showNotice(error.message, true);
    if (button) button.disabled = false;
  }
}

export function showGitCommitMenu(event) {
  showContextMenu(event.clientX, event.clientY, [
    { label: 'Commit preparado', icon: 'git', onSelect: () => void gitCommitWithOptions() },
    { label: 'Commit de todos los cambios', icon: 'plus', onSelect: () => void gitCommitWithOptions({ all: true }) },
    { label: 'Modificar último commit (Amend)', icon: 'edit', onSelect: () => void gitCommitWithOptions({ amend: true }) },
  ]);
}

export async function gitShowHistory(anchorEvent) {
  const commits = await post('/api/workspace/git/log', { taskId: gitTaskId(), limit: 20 });
  showContextMenu(anchorEvent?.clientX ?? window.innerWidth / 2, anchorEvent?.clientY ?? 110, [
    ...(commits.length ? commits.map((commit) => ({
      label: `${commit.shortHash} · ${commit.subject}`,
      icon: 'clock',
      onSelect: async () => {
        try {
          const diff = await post('/api/workspace/git/show-commit', { taskId: gitTaskId(), hash: commit.hash });
          const dialog = document.createElement('dialog');
          dialog.className = 'git-history-dialog';
          const heading = element('div', 'git-history-heading');
          heading.append(element('strong', '', `${commit.shortHash} · ${commit.subject}`), element('span', '', `${commit.author} · ${commit.date}`));
          const close = element('button', 'icon-button', '×');
          close.type = 'button';
          close.setAttribute('aria-label', 'Cerrar');
          close.addEventListener('click', () => dialog.close());
          heading.append(close);
          const pre = element('pre', 'git-history-diff', diff || 'Este commit no tiene cambios visibles.');
          dialog.append(heading, pre);
          document.body.append(dialog);
          dialog.addEventListener('close', () => dialog.remove(), { once: true });
          dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
          dialog.showModal();
        } catch (error) { showNotice(error.message, true); }
      },
    })) : [{ label: 'No hay commits todavía', icon: 'clock', onSelect: () => undefined }]),
  ]);
}

export async function gitStash() {
  const message = await promptDialog({
    eyebrow: 'STASH', title: 'Guardar cambios temporalmente', label: 'Mensaje (opcional)',
    placeholder: 'WIP', confirmText: 'Guardar stash', iconName: 'archive',
  });
  if (message === null) return;
  await post('/api/workspace/git/stash-push', { taskId: gitTaskId(), message: message.trim(), includeUntracked: true });
  await gitRefreshAfterAction('Cambios guardados en stash.');
}

export function showGitMoreMenu(event) {
  showContextMenu(event.clientX, event.clientY, [
    { label: 'Ver historial de commits', icon: 'clock', onSelect: () => void gitShowHistory(event) },
    { label: 'Guardar cambios en stash…', icon: 'archive', onSelect: () => void gitStash() },
    { label: 'Actualizar desde remotos (Fetch)', icon: 'refresh', onSelect: async () => { await post('/api/workspace/git/fetch', { taskId: gitTaskId() }); await gitRefreshAfterAction('Remotos actualizados.'); } },
    { label: 'Abortar operación en curso', icon: 'undo', danger: true, onSelect: async () => {
      if (!S.gitState?.operation) { showNotice('No hay ninguna operación de Git en curso.', true); return; }
      await post('/api/workspace/git/abort', { taskId: gitTaskId(), operation: S.gitState.operation });
      await gitRefreshAfterAction('Operación abortada.');
    } },
  ]);
}

// Full-text search over the workspace, modelled after the VS Code Search view: query + replace, case/word/regex
// toggles, include/exclude globs, an "only changed files" scope, results grouped by file and click-to-open at line.
