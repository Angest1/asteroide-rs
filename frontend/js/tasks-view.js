/** Task orchestration glue (SRP: loading, refresh, events and header status only). */
import { S } from './state.js';
import { api, post } from './api.js';
import { addLog, renderArtifacts, renderEvents } from './artifacts-view.js';
import { loadTaskChanges, onChangesEvent, renderChangesView, resetTurnObservability, updateChangesBadge } from './changes-view.js';
import { forceFollowMessages } from './chat-view.js';
import { currentWorkspace, isRunning, loadDraft, renderAgents, renderComposer, saveDraft, taskActive, workspacePathKey } from './composer.js';
import { closeAllEditorTabs } from './editor-view.js';
import { refreshGitIfVisible } from './git-ops.js';
import { renderHistory } from './history-view.js';
import { detectCompletions, scheduleRender } from './messages-view.js';
import { renderConversationMetrics, scheduleMetrics } from './metrics-view.js';
import { agentsSignature, artifactsSignature, eventsSignature, gated, historySignature, metricsSignature, renderLive, renderRolesNow, rolesSignature, safeSignature, safely } from './render.js';
import { renderRolesView } from './roles-view.js';
import { closeSidebar, setDrawer, setSidebarView, setTab } from './shell.js';
import { persistSession } from './state.js';
import { loadTaskTerminals, onTerminalEvent, renderTerminalsView, updateTerminalsBadge } from './terminals-view.js';
import { invalidateWorkspaceViews } from './tree-ops.js';
import { renderSidebarTree, sidebarTreeSignature } from './tree-view.js';
import { showNotice } from './ui.js';
import { renderFlowView } from './workflow.js';
import { $, button, element, icon } from './dom.js';
import { displayStatus, duration, resultsWallClockMs, roleName, statusClass, workspaceLabel } from './format.js';

export function statusInfo(task) {
  const busyInProject = (S.state?.tasks || []).some((other) => other.id !== task.id && other.status === 'running' && String(other.workspacePath).toLowerCase() === String(task.workspacePath).toLowerCase());
  const orphan = S.state?.activeRuns && ['running', 'queued'].includes(task.status) && !S.state.activeRuns.includes(task.id);
  if (orphan) return { label: 'DETENIDA', className: 'paused', title: 'La tarea figura en curso pero ya no tiene un proceso activo. Pulsa Reanudar.' };
  switch (task.status) {
    case 'running': return { label: 'TRABAJANDO', className: 'live', title: `El agente está trabajando${task.currentStage ? ` (${task.currentStage})` : ''}` };
    case 'queued': return { label: 'EN COLA', className: 'queued', title: busyInProject ? 'Esperando a que termine otra tarea en este mismo proyecto' : 'A punto de empezar' };
    case 'awaiting_approval': return { label: 'APROBACIÓN', className: 'approval', title: 'Espera tu aprobación para continuar' };
    case 'awaiting_input': return { label: 'PREGUNTA', className: 'approval', title: 'El agente espera tu respuesta para continuar' };
    case 'interrupted': return { label: 'INTERRUMPIDA', className: 'paused', title: 'Detenida; puedes reanudarla donde quedó' };
    case 'blocked': return { label: 'BLOQUEADA', className: 'blocked', title: task.error || 'Bloqueada por una dependencia, gate o recurso ocupado' };
    case 'failed': return { label: 'ERROR', className: 'failed', title: task.error || 'La ejecución falló' };
    case 'completed': return { label: 'LISTA', className: 'done', title: 'Terminó correctamente' };
    default: return { label: String(task.status).toUpperCase(), className: '', title: String(task.status) };
  }
}

export function renderStatusSummary() {
  const root = $('#status-summary');
  const tasks = (S.state?.tasks || []).filter((task) => !task.archived);
  const count = (predicate) => tasks.filter(predicate).length;
  const live = count((task) => task.status === 'running');
  const queued = count((task) => ['queued', 'awaiting_approval'].includes(task.status));
  const attention = count((task) => ['failed', 'blocked', 'interrupted'].includes(task.status));
  const chip = (label, filter, className, number) => {
    const node = element('button', `summary-chip ${className}${S.statusFilter === filter ? ' selected' : ''}`);
    node.type = 'button'; node.dataset.action = 'status-filter'; node.dataset.filter = filter;
    node.append(label, ' ', element('b', '', number));
    return node;
  };
  // Rebuild the chips only when their numbers change, so a running chat does not make them flicker.
  const chipSignature = `${tasks.length}:${live}:${queued}:${attention}:${S.statusFilter}`;
  if (root.dataset.chipSignature !== chipSignature) {
    root.dataset.chipSignature = chipSignature;
    root.replaceChildren(chip('Todos', 'all', '', tasks.length), chip('Activos', 'active', live ? 'live' : queued ? 'queued' : '', live + queued), chip('Atención', 'attention', attention ? 'attention' : '', attention));
  }
  const running = (S.state?.tasks || []).filter((task) => task.status === 'running').length;
  // The window shell already prefixes the app name, so the page title carries the conversation instead (no duplicate).
  const chatName = S.selectedTask ? (S.selectedTask.title || S.selectedTask.prompt.slice(0, 60)) : 'Nuevo chat';
  document.title = running ? `[${running} trabajando] ${chatName}` : chatName;
}

export function startRename(taskId) {
  const item = [...document.querySelectorAll('.history-item')].find((node) => node.dataset.task === taskId);
  const task = S.state.tasks.find((entry) => entry.id === taskId);
  if (!item || !task) return;
  // An abandoned rename can leave its input in the row; clear it so the title is always there to replace.
  const stale = item.querySelector('.rename-input');
  if (stale) stale.replaceWith(element('strong', 'history-title', task.title || task.prompt || ''));
  const input = element('input', 'rename-input'); input.type = 'text'; input.maxLength = 120; input.value = task.title || '';
  const title = item.querySelector('.history-title');
  if (!title) return;
  title.replaceWith(input);
  input.focus(); input.select();
  let done = false;
  const finish = async (commit) => {
    if (done) return; done = true;
    const value = input.value.trim();
    if (commit && value && value !== task.title) {
      try { const updated = await post(`/api/tasks/${encodeURIComponent(taskId)}/rename`, { title: value }); upsertTask(updated); if (S.selectedTask?.id === taskId) S.selectedTask = updated; }
      catch (error) { showNotice(error.message, true); }
    }
    // Restore the title even when nothing was committed, so the row never stays in edit mode.
    const current = S.state?.tasks?.find((entry) => entry.id === taskId);
    input.replaceWith(element('strong', 'history-title', current?.title || task.title || task.prompt || ''));
    render();
  };
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); void finish(true); }
    if (event.key === 'Escape') { event.preventDefault(); void finish(false); }
  });
  input.addEventListener('blur', () => void finish(true));
  input.addEventListener('click', (event) => event.stopPropagation());
}

export function upsertTask(task) {
  if (!S.state) return;
  const summary = {
    id: task.id, title: task.title || task.prompt.slice(0, 60), prompt: task.prompt.slice(0, 200), status: task.status,
    createdAt: task.createdAt, updatedAt: task.updatedAt, workspacePath: task.workspacePath, currentStage: task.currentStage,
    mode: task.mode ?? 'pipeline', agent: task.agent ?? null, archived: task.archived === true, turn: task.turn ?? 1, messageCount: task.messages.length,
  };
  const index = S.state.tasks.findIndex((entry) => entry.id === task.id);
  if (index >= 0) S.state.tasks[index] = summary; else S.state.tasks.unshift(summary);
}

/* ---------- header, stage tracker, banners ---------- */

export function statusLine(task) {
  if (!task) return 'Listo';
  const stage = task.currentStage ? ` · ${task.currentStage}` : '';
  switch (task.status) {
    case 'running': return `Trabajando${stage}`;
    case 'queued': return isRunning(task.id) && S.state.activeRuns.length > 1 ? 'En cola, esperando otra tarea' : 'En cola';
    case 'awaiting_approval': return `Esperando aprobación${stage}`;
    case 'awaiting_input': return 'Esperando tu respuesta';
    case 'completed': return (task.mode ?? 'pipeline') === 'pipeline' ? 'Flujo entregado' : 'Completado';
    case 'failed': return 'Falló';
    case 'interrupted': return 'Interrumpido';
    case 'blocked': return 'Bloqueado';
    default: return task.status;
  }
}

export function renderHeader() {
  const task = S.selectedTask;
  $('#chat-title').textContent = task ? (task.title || task.prompt.slice(0, 60)) : 'Nuevo chat';
  const modeText = task ? `${S.MODE_NAMES[task.mode ?? 'pipeline']}${task.agent ? ` · ${S.AGENT_NAMES[task.agent]}` : ''}` : `${S.MODE_NAMES[S.composerMode]}${S.composerMode !== 'pipeline' && S.composerAgent ? ` · ${S.AGENT_NAMES[S.composerAgent]}` : ''}`;
  const subtitle = $('#chat-subtitle');
  subtitle.replaceChildren();
  if (task) {
    subtitle.append(element('span', `status-pill ${statusClass(task.status)}`, statusLine(task)));
    subtitle.append(element('span', 'elapsed', ''));
    subtitle.append(` ${modeText} · ${task.workspacePath}`);
    const idChip = element('span', 'task-id', task.id);
    idChip.title = `Task ${task.id}`;
    subtitle.append(' ', idChip);
  } else subtitle.append(`${modeText} · ${currentWorkspace()}`);
  subtitle.title = task ? task.workspacePath : currentWorkspace();
  $('#workspace-name').textContent = workspaceLabel(currentWorkspace());
  $('#workspace-name').title = currentWorkspace();
  const hiddenCount = task ? task.messages.filter((message) => message.hidden).length : 0;
  const toggle = $('#toggle-hidden');
  toggle.classList.toggle('hidden', !hiddenCount);
  toggle.title = S.showHidden ? `Ocultar mensajes archivados (${hiddenCount})` : `Ver mensajes ocultos (${hiddenCount})`;
  toggle.setAttribute('aria-label', toggle.title);
  toggle.classList.toggle('active', S.showHidden);
  toggle.replaceChildren(
    icon(S.showHidden ? 'eye-off' : 'eye', 'toolbar-btn-icon'),
    element('span', 'toggle-hidden-count', String(hiddenCount))
  );
  renderStatusSummary();
  tickElapsed();
}

export function tickElapsed() {
  const span = document.querySelector('#chat-subtitle .elapsed');
  if (!span) return;
  const running = S.selectedTask?.results.find((result) => result.status === 'running' && result.startedAt);
  const live = S.selectedTask?.messages.findLast((message) => message.streaming);
  const start = running?.startedAt || live?.timestamp;
  span.textContent = S.selectedTask?.status === 'running' && start ? ` ${duration(Date.now() - new Date(start).getTime())} ` : '';
  for (const node of document.querySelectorAll('.live-elapsed')) {
    const startedAt = Number(node.dataset.start);
    if (startedAt) node.textContent = duration(Date.now() - startedAt);
  }
}

export function renderStageTracker() {
  const root = $('#stage-tracker'); root.replaceChildren();
  const task = S.selectedTask;
  if (!task || (task.mode ?? 'pipeline') !== 'pipeline' || task.pipeline.length < 2) { root.classList.add('hidden'); return; }
  root.classList.remove('hidden');
  task.pipeline.forEach((stage, index) => {
    const result = task.results.find((entry) => entry.stageId === stage.id);
    const profile = S.state.config.profiles[stage.profile];
    const enabled = stage.enabled && !!profile && S.state.config.agents[profile?.agent]?.enabled;
    const status = result?.status || (index < task.stageIndex ? 'bypassed' : (enabled ? 'pending' : 'bypassed'));
    if (index) root.append(element('span', 'tracker-sep', '›'));
    const canRewind = !taskActive(task) && !!result && !['pending', 'running'].includes(result.status);
    const chip = element('span', `tracker-chip ${statusClass(status)}${task.currentStage === stage.id && taskActive(task) ? ' current' : ''}${canRewind ? ' tracker-chip-action' : ''}`);
    const iconName = status === 'completed' ? 'check' : status === 'failed' ? 'alert' : status === 'running' ? 'circle-dot' : status === 'blocked' ? 'pause' : 'circle';
    chip.append(icon(iconName, 'tracker-icon-svg'), element('span', '', roleName(stage.role)));
    if (canRewind) {
      chip.dataset.action = 'rewind-stage'; chip.dataset.stage = stage.id;
      chip.setAttribute('role', 'button'); chip.tabIndex = 0;
      chip.title = `${stage.id} · Rebobinar a esta etapa: reinicia esta etapa y las siguientes, y conserva las anteriores.`;
    } else {
      chip.title = `${stage.id} · ${displayStatus(status)}${result?.error ? ` · ${result.error}` : ''}`;
    }
    root.append(chip);
  });
  if (task.status === 'completed') {
    root.append(element('span', 'tracker-sep', '›'));
    const delivered = element('span', 'tracker-chip safe delivered');
    delivered.append(icon('check', 'tracker-icon-svg'), element('span', '', 'ENTREGADO'));
    delivered.title = 'Flujo completado y entregado';
    root.append(delivered);
  }
}

export function renderRunBanner() {
  const root = $('#run-banner'); root.replaceChildren();
  const task = S.selectedTask;
  const showResume = task && S.RESUMABLE_STATUSES.includes(task.status);
  const showQueued = task && task.status === 'queued';
  const showUndo = Boolean(task && task.lastRewindId && !taskActive(task));
  if (showUndo) {
    root.classList.remove('hidden');
    root.className = 'run-banner';
    const copy = element('div', 'run-banner-copy');
    copy.append(element('strong', '', 'Proyecto rebobinado'), element('small', '', 'Los archivos volvieron al estado anterior a la interacción y esas interacciones están ocultas.'));
    const actions = element('div', 'run-banner-actions');
    actions.append(button([icon('undo'), ' Deshacer rebobinado'], 'rewind-undo', 'primary-small'));
    if (showResume) actions.append(button([icon('refresh'), ' Reanudar'], 'resume-task', 'secondary-button'));
    root.append(copy, actions);
    return;
  }
  // A finished pipeline is a delivered result, not a wait for another turn: say it plainly.
  if (task && (task.mode ?? 'pipeline') === 'pipeline' && task.status === 'completed') {
    root.classList.remove('hidden');
    root.className = 'run-banner delivered';
    const completed = task.results.filter((result) => ['completed', 'bypassed'].includes(result.status)).length;
    const durationMs = resultsWallClockMs(task.results);
    const detail = [`${completed} etapa${completed === 1 ? '' : 's'}`, durationMs ? duration(durationMs) : '', 'revisa los artefactos o empieza otro chat'].filter(Boolean).join(' · ');
    const copy = element('div', 'run-banner-copy');
    copy.append(element('strong', '', 'Flujo entregado'), element('small', '', detail));
    const fresh = button([icon('plus'), ' Nuevo chat'], 'new-chat', 'primary-small');
    fresh.addEventListener('click', () => newChat());
    const actions = element('div', 'run-banner-actions');
    actions.append(fresh);
    root.append(copy, actions);
    return;
  }
  if (!showResume && !showQueued) { root.classList.add('hidden'); return; }
  root.classList.remove('hidden');
  root.className = `run-banner ${showResume ? statusClass(task.status) : 'running'}`;
  const copy = element('div', 'run-banner-copy');
  if (showResume) {
    const failed = task.results.findLast((result) => ['failed', 'blocked'].includes(result.status));
    const stage = failed?.stageId || task.pipeline[task.stageIndex]?.id;
    const headline = task.status === 'interrupted' ? 'Ejecución interrumpida' : task.status === 'failed' ? 'La ejecución falló' : 'La ejecución quedó bloqueada';
    copy.append(element('strong', '', `${headline}${stage ? ` en "${stage}"` : ''}`));
    const reason = task.error || failed?.error;
    if (reason) copy.append(element('small', '', reason.length > 280 ? `${reason.slice(0, 280)}…` : reason));
    root.append(copy, button([icon('refresh'), ' Reanudar'], 'resume-task', 'primary-small'));
  } else {
    copy.append(element('strong', '', 'En cola'), element('small', '', 'Esperando a que termine otra tarea en este proyecto.'));
    root.append(copy, button('Cancelar', 'interrupt-task', 'small-button'));
  }
}

/** The dialog an agent opened by asking a question; answering resumes the same stage session. */

export function questionCard(question) {
  const card = element('div', 'approval-card question-card');
  const title = element('div', 'approval-title');
  title.append(icon('circle-dot', 'approval-icon'), element('span', '', 'PREGUNTA'));
  card.append(title);
  if (question.header) card.append(element('strong', 'question-heading', question.header));
  card.append(element('p', 'approval-details', question.question));
  const boxes = [];
  if (question.options?.length) {
    const list = element('div', 'question-options');
    const name = `q-${question.id}`;
    for (const option of question.options) {
      const label = element('label', 'question-option');
      const input = element('input'); input.type = question.multiple ? 'checkbox' : 'radio'; input.name = name; input.value = option.label;
      boxes.push({ input, label: option.label });
      const copy = element('span', 'question-option-copy');
      copy.append(element('strong', '', option.label));
      if (option.description) copy.append(element('small', '', option.description));
      label.append(input, copy); list.append(label);
    }
    card.append(list);
  }
  const custom = element('textarea', 'question-custom');
  custom.rows = 2; custom.maxLength = 8000; custom.placeholder = 'O escribe tu propia respuesta…';
  if (question.custom !== false) card.append(custom);
  const actions = element('div', 'approval-actions');
  const submit = element('button', 'approve-button'); submit.type = 'button'; submit.textContent = 'Enviar respuesta';
  submit.addEventListener('click', async () => {
    const selected = boxes.filter((box) => box.input.checked).map((box) => box.label);
    const text = custom.value.trim();
    if (!selected.length && !text) { showNotice('Elige una opción o escribe una respuesta.', true); return; }
    submit.disabled = true;
    try {
      S.selectedTask = await post(`/api/tasks/${encodeURIComponent(S.selectedTask.id)}/answer`, { questionId: question.id, selected, custom: text || undefined });
      upsertTask(S.selectedTask); forceFollowMessages(); render();
    } catch (error) { showNotice(error.message, true); submit.disabled = false; }
  });
  actions.append(submit);
  card.append(actions);
  return card;
}

export function renderApprovals() {
  const root = $('#approvals'); root.replaceChildren();
  if (!S.selectedTask) return;
  if (S.selectedTask.pendingQuestion) root.append(questionCard(S.selectedTask.pendingQuestion));
  const pending = S.selectedTask.approvals.filter((approval) => approval.status === 'pending');
  for (const approval of pending) {
    const card = element('div', 'approval-card');
    const title = element('div', 'approval-title');
    title.append(icon('shield', 'approval-icon'));
    const kind = approval.kind === 'human-stage' ? 'APROBACIÓN HUMANA' : approval.kind === 'stage-output' ? 'REVISIÓN DE SALIDA' : approval.kind === 'consensus' ? 'CONSENSO DE AGENTES' : 'APROBACIÓN DEL HARNESS';
    title.append(element('span', '', `${kind}${approval.stageId ? ` · ${approval.stageId}` : ''}`));
    card.append(title, element('p', 'approval-details', approval.details));
    if (approval.kind !== 'consensus') {
      const actions = element('div', 'approval-actions');
      const output = approval.kind === 'stage-output';
      actions.append(button(output ? 'Aprobar y continuar' : 'Aprobar', 'resolve-approval', 'approve-button', { approval: approval.id, decision: 'approve' }));
      if (output) {
        actions.append(button([icon('edit'), ' Pedir cambios'], 'stage-feedback', 'secondary-button', { stage: approval.stageId }));
        actions.append(button([icon('edit-doc'), ' Editar salida'], 'stage-edit', 'secondary-button', { stage: approval.stageId }));
      }
      actions.append(button(output ? 'Rechazar' : 'Denegar', 'resolve-approval', 'deny-button', { approval: approval.id, decision: 'deny' }));
      card.append(actions);
    } else card.append(element('p', 'approval-details', 'El consenso de agentes no se aprueba manualmente; ajusta la configuración del gate.'));
    root.append(card);
  }
}

/* ---------- messages ---------- */

export function render() {
  if (!S.state) return;
  // Each region rebuilds only when its own inputs changed, so a chat/task update no longer replaces the drawer, the
  // sidebar or a control the user is interacting with (open dropdown, focused select…).
  safely('agents', () => gated('agents', safeSignature(agentsSignature), renderAgents));
  safely('roles', () => gated('roles', safeSignature(rolesSignature), renderFlowView));
  safely('history', () => gated('history', safeSignature(historySignature), renderHistory));
  safely('sidebar-tree', () => gated('sidebar-tree', safeSignature(sidebarTreeSignature), renderSidebarTree));
  safely('artifacts', () => gated('artifacts', safeSignature(artifactsSignature), renderArtifacts));
  safely('events', () => gated('events', safeSignature(eventsSignature), renderEvents));
  if (S.activeTab === 'roles' && !$('#drawer').classList.contains('hidden')) {
    safely('roles-view', renderRolesView);
  }
  if (S.activeTab === 'metrics' && !$('#drawer').classList.contains('hidden')) {
    safely('metrics', () => gated('metrics', safeSignature(metricsSignature), renderConversationMetrics));
  }
  renderLive();
}

export async function loadTask(taskId, { keepEditor = false } = {}) {
  const [task] = await Promise.all([
    api(`/api/tasks/${encodeURIComponent(taskId)}`),
    loadTaskChanges(taskId, true),
    loadTaskTerminals(taskId, true),
  ]);
  const previousId = S.selectedTaskId;
  const previousWorkspace = S.selectedTask?.workspacePath ?? currentWorkspace();
  S.selectedTaskId = task.id; S.selectedTask = task; S.editingMessageIndex = null;
  // Open files belong to one project. Only drop them when the new conversation points at a different
  // workspace; switching chats inside the same project (or while the editor is on screen) keeps it open.
  const sameWorkspace = workspacePathKey(previousWorkspace) === workspacePathKey(task.workspacePath);
  if (!keepEditor && previousId !== task.id && S.editorTabs.length && !sameWorkspace) closeAllEditorTabs(true);
  resetTurnObservability();
  persistSession();
  scheduleRender();
  return task;
}

export function clearSelection() {
  closeAllEditorTabs(true);
  S.selectedTaskId = ''; S.selectedTask = null; S.editingMessageIndex = null;
  resetTurnObservability();
  S.taskChanges = { files: [], summary: null };
  S.changesLoaded = false;
  S.taskTerminals = [];
  S.openTerminals.clear();
  S.terminalsLoaded = false;
  updateChangesBadge(0);
  updateTerminalsBadge(0);
  renderChangesView();
  renderTerminalsView();
  persistSession();
}

export async function refresh({ quiet = false } = {}) {
  try {
    S.state = await api('/api/state');
    detectCompletions();
    if (S.state.assets) {
      S.knownAssets ??= S.state.assets;
      if (S.state.assets !== S.knownAssets) {
        // The UI files changed on disk (an update): reload when nothing would be lost, otherwise just tell the user.
        const idle = !$('#message').value.trim() && !(S.state.tasks || []).some((task) => S.ACTIVE_STATUSES.includes(task.status));
        if (idle) { location.reload(); return; }
        if (!S.assetNoticeShown) { S.assetNoticeShown = true; showNotice('Hay una versión nueva de la interfaz. Recarga la página (Ctrl+F5) cuando termines lo que estás haciendo.'); }
      }
    }
    if (S.selectedTaskId && (!S.connected || !S.selectedTask || S.selectedTask.id !== S.selectedTaskId || Date.now() - S.lastEventAt > 4000)) {
      try { await loadTask(S.selectedTaskId); }
      catch { clearSelection(); }
    }
    S.initialSelectionDone = true;
    render();
    if (!S.modelCatalogs && !S.modelsLoading) void refreshModels();
  } catch (error) { if (!quiet) showNotice(error.message, true); }
}

export async function refreshModels({ force = false } = {}) {
  const refreshButton = $('#refresh-models');
  S.modelsLoading = true;
  refreshButton.disabled = true; refreshButton.replaceChildren(icon('refresh', 'spinning'));
  $('#model-status').textContent = 'Consultando los harnesses…';
  try {
    S.modelCatalogs = await api(force ? '/api/models?refresh=1' : '/api/models');
    const summary = Object.entries(S.modelCatalogs).map(([agent, catalog]) => {
      const label = S.AGENT_NAMES[agent] || agent;
      if (catalog.source === 'Claude Code aliases') return `${label}: aliases`;
      if (catalog.source === 'config/models.json') return `${label}: ${catalog.models.length}*`;
      if (catalog.source === 'error') return `${label}: falló la consulta`;
      return catalog.models.length ? `${label}: ${catalog.models.length}` : `${label}: sin catálogo`;
    });
    $('#model-status').textContent = summary.join(' · ');
    const queryErrors = Object.entries(S.modelCatalogs)
      .filter(([_, catalog]) => catalog.source === 'error' && catalog.detail)
      .map(([agent, catalog]) => `${S.AGENT_NAMES[agent] || agent}: ${catalog.detail}`);
    $('#model-status').title = queryErrors.length
      ? `Errores al consultar modelos:\n${queryErrors.join('\n')}`
      : 'Modelos disponibles por proveedor. Edita config/models.json para listas personalizadas o deja [] para detección automática.';
    renderRolesNow();
    renderComposer();
  } catch (error) {
    $('#model-status').textContent = 'No se pudieron consultar los modelos.';
    $('#model-status').title = error.message;
    showNotice(error.message, true);
  } finally {
    S.modelsLoading = false;
    refreshButton.disabled = false; refreshButton.replaceChildren(icon('refresh'));
  }
}

/* ---------- live events (SSE) ---------- */

export function setConnection(isConnected) {
  S.connected = isConnected;
  const pill = $('#connection');
  pill.classList.toggle('offline', !isConnected);
  // The pill shows only the colored dot; the text lives in the tooltip/aria-label.
  const label = isConnected ? 'En vivo' : 'Sin conexión: reconectando…';
  pill.title = label;
  pill.setAttribute('aria-label', label);
  $('#connection-text').textContent = '';
}

export function onTaskSnapshot(task) {
  S.lastEventAt = Date.now();
  upsertTask(task);
  detectCompletions();
  if (task.id === S.selectedTaskId) {
    S.selectedTask = task;
    if (task.status === 'completed' || task.status === 'failed' || task.status === 'interrupted' || task.status === 'blocked') {
      loadTaskChanges(task.id, true).catch(() => undefined);
    }
    safely('events', () => gated('events', safeSignature(eventsSignature), renderEvents));
    safely('artifacts', () => gated('artifacts', safeSignature(artifactsSignature), renderArtifacts));
    scheduleMetrics();
    scheduleRender();
  }
  scheduleSidebar();
}

export function scheduleSidebar() {
  if (S.sidebarQueued) return;
  S.sidebarQueued = true;
  setTimeout(() => {
    S.sidebarQueued = false;
    if (!S.state) return;
    if (!document.activeElement?.matches?.('.rename-input')) safely('history', () => gated('history', safeSignature(historySignature), renderHistory));
    if (!$('#drawer').classList.contains('hidden') && S.activeTab === 'flow' && !document.activeElement?.closest?.('.drawer')) safely('roles', () => gated('roles', safeSignature(rolesSignature), renderFlowView));
  }, 400);
}

/** Same rule as the server (src/pipeline/live-steps.ts): consecutive text joins its step, a file step replaces the earlier one for its path, anything else is appended. */
function upsertSegment(list, segment) {
  const last = list.at(-1);
  if (segment.kind === 'text' && last?.kind === 'text') return [...list.slice(0, -1), { kind: 'text', text: (last.text + segment.text).slice(-250000) }];
  if (segment.kind === 'file') {
    const index = list.findIndex((item) => item.kind === 'file' && item.path === segment.path);
    if (index >= 0) return list.map((item, position) => (position === index ? segment : item));
  }
  return [...list, segment].slice(-500);
}

export function onDelta(delta) {
  S.lastEventAt = Date.now();
  if (!S.selectedTask || delta.taskId !== S.selectedTask.id) return;
  const message = S.selectedTask.messages.findLast((item) => item.stageId === delta.stageId && item.streaming);
  if (!message) return;
  if (delta.content !== undefined && message.content.length === delta.contentOffset) message.content += delta.content;
  if (delta.reasoning !== undefined && (message.reasoning?.length ?? 0) === delta.reasoningOffset) message.reasoning = (message.reasoning || '') + delta.reasoning;
  if (delta.step) message.step = delta.step;
  if (delta.tool) message.tools = [...(message.tools || []), delta.tool].slice(-200);
  // The server decides the steps (text, reasoning, action, command, file) and sends them in order; the UI only applies them.
  for (const step of delta.segments || []) message.segments = upsertSegment(message.segments || [], step);
  if (delta.usage) { message.usage = delta.usage; scheduleMetrics(); }
  scheduleRender();
}

export function connectEvents() {
  const source = new EventSource(S.accessToken ? `/api/events?token=${encodeURIComponent(S.accessToken)}` : '/api/events');
  source.addEventListener('hello', () => { setConnection(true); void refresh({ quiet: true }); });
  source.addEventListener('task', (event) => { try { onTaskSnapshot(JSON.parse(event.data)); } catch { /* ignore malformed event */ } });
  source.addEventListener('delta', (event) => { try { onDelta(JSON.parse(event.data)); } catch { /* ignore malformed event */ } });
  source.addEventListener('log', (event) => { try { addLog(JSON.parse(event.data)); } catch { /* ignore malformed event */ } });
  source.addEventListener('changes', (event) => { try { onChangesEvent(JSON.parse(event.data)); } catch { /* ignore malformed event */ } });
  source.addEventListener('terminal', (event) => { try { onTerminalEvent(JSON.parse(event.data)); scheduleRender(); } catch { /* ignore malformed event */ } });
  source.addEventListener('reload', (event) => {
    let data = {};
    try { data = JSON.parse(event.data); } catch { data = {}; }
    if (data.type === 'css') {
      for (const link of document.querySelectorAll('link[rel="stylesheet"]')) {
        const url = new URL(link.href, location.href);
        url.searchParams.set('_v', String(data.timestamp || Date.now()));
        link.href = url.toString();
      }
      return;
    }
    // Never interrupt an active turn with a full reload; warn and let the page reload once idle.
    if (taskActive(S.selectedTask) || (S.state?.tasks || []).some((task) => S.ACTIVE_STATUSES.includes(task.status))) {
      if (!S.assetNoticeShown) {
        S.assetNoticeShown = true;
        showNotice('Hay una versión nueva de la interfaz. Recarga la página (Ctrl+F5) cuando termine el turno.');
      }
      return;
    }
    location.reload();
  });
  source.onerror = () => setConnection(false);
}

/* ---------- event wiring ---------- */

/* Theme toggle (Cósmico -> Gris Oscuro -> Claro). The palette lives in CSS; theme.js owns persistence. */

export function newChat() {
  S.showHidden = false;
  saveDraft();
  clearSelection();
  setSidebarView('conversations');
  closeSidebar();
  render(); loadDraft(); $('#message').focus();
}

export async function activateWorkspace(workspacePath) {
  clearSelection();
  $('#workspace-dialog').close();
  invalidateWorkspaceViews();
  await refresh();
  refreshGitIfVisible();
  showNotice(`Proyecto activo: ${workspacePath}`);
  $('#message').focus();
}

export async function syncActiveWorkspaceToTask(taskId) {
  const task = (S.state?.tasks || []).find((item) => item.id === taskId);
  const target = task?.workspacePath;
  if (!target || workspacePathKey(target) === workspacePathKey(currentWorkspace())) return;
  try {
    const result = await post('/api/workspace/select', { workspacePath: target });
    if (S.state) S.state.workspacePath = result.workspacePath || target;
    invalidateWorkspaceViews();
  } catch { /* the conversation still loads if the active project could not be switched */ }
}

export async function selectTask(taskId) {
  S.showHidden = false;
  saveDraft();
  const task = (S.state?.tasks || []).find((item) => item.id === taskId);
  const sameProject = !task?.workspacePath || workspacePathKey(task.workspacePath) === workspacePathKey(currentWorkspace());
  // The editor only survives when the chat belongs to the project already on screen; opening a chat from
  // another project switches the active project, so its files no longer belong to what the sidebar shows.
  const keepEditor = S.editorView && sameProject;
  // Load the task first (its workspace is compared against the project still active here), then make its
  // project the active one so the tree, the Git panel and the title all follow the conversation.
  await loadTask(taskId, { keepEditor });
  await syncActiveWorkspaceToTask(taskId);
  closeSidebar();
  if (keepEditor) { setDrawer(true); setTab('chat'); }
  forceFollowMessages();
  render(); loadDraft();
  refreshGitIfVisible();
  const root = $('#messages'); root.scrollTop = root.scrollHeight;
}
