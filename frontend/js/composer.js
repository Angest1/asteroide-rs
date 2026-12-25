/** Message composer (SRP: drafting and sending only). Models, efforts, drafts and modes. */
import { S } from './state.js';
import { post } from './api.js';
import { resetTurnObservability } from './changes-view.js';
import { forceFollowMessages } from './chat-view.js';
import { autoSelectDrawerTab } from './shell.js';
import { persistSession } from './state.js';
import { refresh, render, upsertTask } from './tasks-view.js';
import { showNotice } from './ui.js';
import { $, brandAvatar, button, element, icon, safeStorage } from './dom.js';
import { roleName } from './format.js';
import { selectElement } from './select.js';
import { clearAttachments, composeMessage } from './composer-assist.js';

export const agentLabel = (profile) => `${S.AGENT_NAMES[profile?.agent] || profile?.agent || ''}${profile?.provider ? ` · ${profile.provider}` : ''}`;

export function configModelForRole(role, profile) { return S.state.config.roleModels?.[role] ?? profile?.model ?? ''; }

export function configEffortForRole(role, profile) { return S.state.config.roleEfforts?.[role] ?? profile?.effort ?? ''; }

/** Effort levels a harness offers: per-model when the catalog advertises them (Codex), else catalog-wide (Claude). */

export function effortOptionsFor(agent, model) {
  const catalog = S.modelCatalogs?.[agent];
  if (!catalog || catalog.supportsEffort !== true) return [];
  const entry = (catalog.models || []).find((item) => item.id === model);
  return (entry?.efforts?.length ? entry.efforts : catalog.efforts) || [];
}

export function effortFreeFormFor(agent) { return S.modelCatalogs?.[agent]?.effortFreeForm === true; }

/** A fixed list (Claude/Codex) becomes a dropdown; an open-ended set (OpenCode variants) becomes a free-text field. */

export function renderEffortControl(role, agent, currentModel, currentEffort) {
  if (effortFreeFormFor(agent)) {
    const input = element('input', 'effort-input role-effort-input');
    input.type = 'text'; input.maxLength = 32; input.autocomplete = 'off';
    input.dataset.action = 'set-role-effort'; input.dataset.role = role;
    input.placeholder = 'Effort: variante'; input.value = currentEffort || '';
    input.setAttribute('aria-label', `Variante de effort para el rol ${roleName(role)}`);
    input.title = 'Variante del modelo OpenCode (provider/model#variant). Vacío = valor por defecto.';
    return input;
  }
  const options = effortOptionsFor(agent, currentModel);
  if (!options.length) return null;
  const select = selectElement('role-select role-effort-select');
  select.dataset.action = 'set-role-effort'; select.dataset.role = role;
  select.setAttribute('aria-label', `Esfuerzo de razonamiento para el rol ${roleName(role)}`);
  const automatic = element('option', '', 'Auto'); automatic.value = '';
  select.append(automatic);
  const available = new Set();
  for (const effort of options) {
    if (available.has(effort.id)) continue;
    available.add(effort.id);
    const option = element('option', '', effort.id);
    option.value = effort.id;
    if (effort.description) option.title = effort.description;
    select.append(option);
  }
  if (currentEffort && !available.has(currentEffort)) { const current = element('option', '', currentEffort); current.value = currentEffort; select.append(current); }
  select.value = currentEffort || '';
  return select;
}

export function taskActive(task) { return !!task && S.ACTIVE_STATUSES.includes(task.status); }

export function isRunning(taskId) { return !!taskId && (S.state?.activeRuns || []).includes(taskId); }

export function currentWorkspace() { return S.state?.workspacePath || S.state?.config?.workspaceRoot || ''; }
/** Normalised key to compare two workspace roots regardless of separator, trailing slash or case. */

export function workspacePathKey(value) { return String(value || '').replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase(); }

/* ---------- completion alerts: OS notification + a short, warm "pop" ---------- */

export function renderAgents() {
  const root = $('#agents'); root.replaceChildren();
  const enabledCount = S.state.agents.filter((agent) => agent.enabled).length;
  $('#agent-count').textContent = `${enabledCount}/${S.state.agents.length}`;
  for (const agent of S.state.agents) {
    const row = element('div', 'agent-row');
    const icon = brandAvatar(S.AGENT_BRAND[agent.id], S.AGENT_ICONS[agent.id] || agent.id.slice(0, 2).toUpperCase(), `agent-icon agent-${agent.id}`);
    const copy = element('div', 'agent-copy');
    copy.append(element('strong', '', S.AGENT_NAMES[agent.id]));
    const description = !agent.installed ? `NO DETECTADO · ${agent.detail}` : agent.runnable ? agent.detail : `SIN ADAPTER · ${agent.detail}`;
    copy.append(element('small', '', description));
    const toggle = element('input', 'agent-toggle'); toggle.type = 'checkbox'; toggle.checked = agent.enabled;
    toggle.setAttribute('aria-label', `${agent.enabled ? 'Desactivar' : 'Activar'} ${S.AGENT_NAMES[agent.id]}`);
    toggle.dataset.action = 'toggle-agent'; toggle.dataset.agent = agent.id;
    row.append(icon, copy, toggle); root.append(row);
    if (agent.id === 'gemini' || agent.id === 'opencode' || agent.id === 'cursor' || agent.id === 'copilot') {
      const risky = element('label', 'auto-approve');
      const box = element('input'); box.type = 'checkbox'; box.checked = S.state.config.agents[agent.id].autoApprove === true;
      box.dataset.action = 'toggle-auto-approve'; box.dataset.agent = agent.id;
      const note = agent.id === 'cursor'
        ? 'Acceso total (--force --sandbox disabled) para todos los roles de este harness (riesgoso).'
        : agent.id === 'copilot'
          ? 'Acceso total (--allow-all --no-ask-user) para este harness (riesgoso).'
          : 'Auto-aprobar todo SOLO en el rol Implementación (riesgoso). Los demás roles nunca se auto-aprueban.';
      risky.append(box, element('span', '', note));
      root.append(risky);
    }
  }
}

export function renderModelSelect(role, agent, currentModel, provider) {
  const select = selectElement('role-select role-model-select');
  select.dataset.action = 'set-role-model'; select.dataset.role = role;
  select.setAttribute('aria-label', `Modelo para el rol ${roleName(role)}`);
  const automatic = element('option', '', 'Auto'); automatic.value = '';
  select.append(automatic);
  const catalog = S.modelCatalogs?.[agent]?.models || [];
  // A generic OpenCode profile shows every model the harness serves; a provider-scoped profile narrows to that provider.
  const scoped = provider ? catalog.filter((model) => model.id.toLowerCase().startsWith(`${provider.toLowerCase()}/`)) : [];
  const models = scoped.length ? scoped : catalog;
  const available = new Set();
  for (const model of models) {
    if (available.has(model.id)) continue;
    available.add(model.id);
    const option = element('option', '', model.name && model.name !== model.id ? `${model.name} · ${model.id}` : model.id);
    option.value = model.id; select.append(option);
  }
  if (currentModel && !available.has(currentModel)) {
    const current = element('option', '', currentModel); current.value = currentModel; select.append(current);
  }
  select.value = currentModel || '';
  return select;
}

export function runnableAgents() {
  return (S.state?.agents || []).filter((agent) => agent.enabled && agent.runnable);
}

export function renderComposer() {
  const task = S.selectedTask;
  const locked = !!task;
  const active = taskActive(task);
  const mode = locked ? (task.mode ?? 'pipeline') : S.composerMode;
  for (const option of document.querySelectorAll('.mode-option')) {
    const selected = option.dataset.mode === mode;
    option.classList.toggle('selected', selected);
    option.setAttribute('aria-checked', String(selected));
    option.disabled = active;
  }
  const select = $('#agent-select');
  const agents = runnableAgents();
  select.replaceChildren();
  for (const agent of agents) { const option = element('option', '', S.AGENT_NAMES[agent.id]); option.value = agent.id; select.append(option); }
  if (!agents.some((agent) => agent.id === S.composerAgent)) S.composerAgent = agents[0]?.id || '';
  select.value = locked && task.agent ? task.agent : S.composerAgent;
  select.disabled = mode === 'pipeline' || active;
  select.classList.toggle('hidden', mode === 'pipeline');
  const modelInput = $('#model-input');
  modelInput.classList.toggle('hidden', mode === 'pipeline');
  modelInput.disabled = active;
  const modelAgent = locked && task.agent ? task.agent : S.composerAgent;
  modelInput.replaceChildren();
  const automaticModel = element('option', '', 'Auto'); automaticModel.value = ''; modelInput.append(automaticModel);
  for (const model of S.modelCatalogs?.[modelAgent]?.models || []) {
    const option = element('option', '', model.name && model.name !== model.id ? model.name : model.id);
    option.value = model.id;
    if (model.name && model.name !== model.id) option.title = model.id;
    modelInput.append(option);
  }
  if (modelInput.dataset.agent !== `${modelAgent}|${task?.id ?? ''}`) {
    modelInput.dataset.agent = `${modelAgent}|${task?.id ?? ''}`;
    modelInput.value = locked ? (task.model ?? S.composerModels[modelAgent] ?? '') : (S.composerModels[modelAgent] ?? '');
  }
  // Reasoning effort: only harnesses that expose it, and only levels the selected model advertises.
  const effortSelect = $('#effort-select');
  const effortInput = $('#effort-input');
  const desiredEffort = locked ? (task.effort ?? S.composerEfforts[modelAgent] ?? '') : (S.composerEfforts[modelAgent] ?? '');
  if (effortFreeFormFor(modelAgent)) {
    // OpenCode: the variant set is provider-defined, so it is typed instead of listed.
    effortSelect.classList.add('hidden');
    if (effortSelect.childElementCount) effortSelect.replaceChildren();
    effortInput.classList.toggle('hidden', mode === 'pipeline');
    if (effortInput.dataset.agent !== `${modelAgent}|${task?.id ?? ''}`) {
      effortInput.dataset.agent = `${modelAgent}|${task?.id ?? ''}`;
      effortInput.value = desiredEffort;
    }
  } else {
    effortInput.classList.add('hidden');
    const effortOptions = effortOptionsFor(modelAgent, modelInput.value.trim());
    const effortVisible = mode !== 'pipeline' && effortOptions.length > 0;
    effortSelect.classList.toggle('hidden', !effortVisible);
    if (!effortVisible) {
      if (effortSelect.childElementCount) effortSelect.replaceChildren();
    } else {
      effortSelect.replaceChildren();
      const automatic = element('option', '', 'Auto'); automatic.value = ''; effortSelect.append(automatic);
      const available = new Set();
      for (const effort of effortOptions) {
        if (available.has(effort.id)) continue;
        available.add(effort.id);
        const option = element('option', '', effort.id);
        option.value = effort.id;
        if (effort.description) option.title = effort.description;
        effortSelect.append(option);
      }
      if (desiredEffort && !available.has(desiredEffort)) { const current = element('option', '', desiredEffort); current.value = desiredEffort; effortSelect.append(current); }
      effortSelect.value = desiredEffort;
    }
  }
  effortSelect.disabled = active;
  effortInput.disabled = active;
  $('#use-worktree').closest('label').classList.toggle('hidden', locked);
  $('#stop').classList.toggle('hidden', !active);
  $('#send').classList.toggle('hidden', active);
  // The "Detener" button is wider than the send icon, so reserve more footer space while running.
  $('#composer')?.classList.toggle('running', active);
  const completedPipeline = task && mode === 'pipeline' && task.status === 'completed';
  const hint = $('#composer-hint');
  if (completedPipeline) hint.textContent = 'Flujo completado';
  else if (locked && mode === 'pipeline') hint.textContent = 'Pipeline activo';
  else if (locked) hint.textContent = 'En curso';
  else if (mode === 'pipeline') hint.textContent = 'Flujo completo';
  else if (mode === 'chat') hint.textContent = 'Solo lectura';
  else hint.textContent = 'Lectura y escritura';
  renderQueued();
  if (!active && !S.sending && S.queuedMessage?.taskId === S.selectedTaskId) {
    const { message } = S.queuedMessage;
    S.queuedMessage = null;
    renderQueued();
    setTimeout(() => { void submitMessage(message); }, 0);
  }
  $('#message').placeholder = active ? 'El agente trabaja… escribe para dejar el mensaje en cola' : task ? (completedPipeline ? 'Flujo entregado · describe otra tarea para el pipeline…' : 'Escribe una respuesta…') : mode === 'pipeline' ? 'Describe la tarea…' : mode === 'chat' ? 'Pregunta sobre el proyecto…' : 'Pide un cambio al agente…';
}

/** Persist the running conversation's agent/model/effort so a background poll cannot revert the choice. */

export async function persistTaskConfig() {
  const task = S.selectedTask;
  if (!task || (task.mode ?? 'pipeline') === 'pipeline' || taskActive(task)) return;
  const model = $('#model-input').value.trim();
  const effort = ($('#effort-input').classList.contains('hidden') ? $('#effort-select').value : $('#effort-input').value).trim();
  try {
    const updated = await post(`/api/tasks/${encodeURIComponent(task.id)}/configure`, {
      agent: task.agent, model: model || null, effort: effort || null,
    });
    if (S.selectedTask && S.selectedTask.id === updated.id) S.selectedTask = updated;
    upsertTask(updated);
  } catch (error) { showNotice(error.message, true); }
}

export async function changeSelectedTaskMode(mode) {
  const task = S.selectedTask;
  if (!task || taskActive(task) || mode === (task.mode ?? 'pipeline')) return;
  const agent = mode === 'pipeline' ? undefined : $('#agent-select').value;
  if (mode !== 'pipeline' && !agent) {
    showNotice('Selecciona un agente antes de cambiar a Chat o Agente.', true);
    renderComposer();
    return;
  }
  try {
    const updated = await post(`/api/tasks/${encodeURIComponent(task.id)}/mode`, { mode, agent });
    S.selectedTask = updated;
    upsertTask(updated);
    render();
    showNotice(`Modo cambiado a ${S.MODE_NAMES[mode]}.`);
  } catch (error) {
    showNotice(error.message, true);
    renderComposer();
  }
}

export function autoGrow() {
  const field = $('#message');
  field.style.height = 'auto';
  field.style.height = `${Math.min(field.scrollHeight, 220)}px`;
}

export function saveDraft() {
  safeStorage('set', `swe-draft:${S.selectedTaskId || 'new'}`, $('#message').value);
}

export function loadDraft() {
  $('#message').value = safeStorage('get', `swe-draft:${S.selectedTaskId || 'new'}`) || '';
  autoGrow();
}

/** A message written while the agent works waits here and is sent when the turn ends. */
export function renderQueued() {
  const box = $('#queued-message');
  if (!box) return;
  const queued = S.queuedMessage;
  if (!queued || queued.taskId !== S.selectedTaskId) { box.classList.add('hidden'); box.replaceChildren(); return; }
  box.classList.remove('hidden');
  const cancel = button(icon('close'), 'cancel-queued', 'msg-action');
  cancel.title = 'Quitar de la cola';
  cancel.setAttribute('aria-label', 'Quitar de la cola');
  cancel.addEventListener('click', () => clearQueuedMessage());
  box.replaceChildren(element('span', 'queued-label', 'En cola'), element('span', 'queued-text', queued.message), cancel);
}

export function clearQueuedMessage() {
  S.queuedMessage = null;
  renderQueued();
}

export async function submitMessage(queuedText) {
  if (S.sending) return;
  const field = $('#message');
  const message = queuedText ?? composeMessage(field.value.trim());
  if (!message) return;
  if (taskActive(S.selectedTask)) {
    if (queuedText !== undefined) return;
    const waiting = S.queuedMessage?.taskId === S.selectedTask.id ? `${S.queuedMessage.message}\n\n` : '';
    S.queuedMessage = { taskId: S.selectedTask.id, message: `${waiting}${message}` };
    field.value = ''; autoGrow(); saveDraft(); clearAttachments();
    renderQueued();
    return;
  }
  const mode = S.selectedTask ? (S.selectedTask.mode ?? 'pipeline') : S.composerMode;
  if (!S.selectedTask && mode !== 'pipeline' && !S.composerAgent) { showNotice('No hay agentes disponibles. Revisa el panel de agentes.', true); return; }
  S.sending = true; $('#send').disabled = true;
  try {
    resetTurnObservability();
    const body = { message };
    const modelChoice = $('#model-input').value.trim();
    const effortChoice = ($('#effort-input').classList.contains('hidden') ? $('#effort-select').value : $('#effort-input').value).trim();
    if (S.selectedTask) {
      body.taskId = S.selectedTask.id;
      if (mode !== 'pipeline') {
        body.agent = $('#agent-select').value;
        if (modelChoice) body.model = modelChoice;
        if (effortChoice) body.effort = effortChoice;
      }
    }
    else {
      body.mode = mode;
      if (mode !== 'pipeline') { body.agent = S.composerAgent; if (modelChoice) body.model = modelChoice; if (effortChoice) body.effort = effortChoice; }
      body.useWorktree = $('#use-worktree').checked;
    }
    const result = await post('/api/chat', body);
    if (result.kind === 'task') {
      S.selectedTaskId = result.task.id; S.selectedTask = result.task;
      persistSession();
      if (queuedText === undefined) { safeStorage('remove', `swe-draft:${body.taskId || 'new'}`); field.value = ''; autoGrow(); clearAttachments(); }
      $('#use-worktree').checked = false;
      upsertTask(result.task);
      forceFollowMessages();
      // A brand-new conversation opens the Metrics rail so usage is visible from the first turn.
      if (!body.taskId) autoSelectDrawerTab('metrics');
    } else {
      if (queuedText === undefined) { field.value = ''; autoGrow(); clearAttachments(); }
      showNotice(result.message);
      await refresh();
    }
    render();
  } catch (error) { showNotice(error.message, true); }
  finally { S.sending = false; $('#send').disabled = false; field.focus(); }
}

/* ---------- activity & logs ---------- */

/** The stage that produced an artifact (null for task-level artifacts such as summary.md). */

export const onModelChange = (event) => {
  const val = event.target.value.trim();
  const agent = (S.selectedTask && S.selectedTask.agent) ? S.selectedTask.agent : S.composerAgent;
  S.composerModels[agent] = val;
  safeStorage('set', 'swe-models', JSON.stringify(S.composerModels));
  if (S.selectedTask && (S.selectedTask.mode ?? 'pipeline') !== 'pipeline') {
    S.selectedTask.model = val || undefined;
  }
  renderComposer();
};

export const onEffortChange = () => {
  const agent = (S.selectedTask && S.selectedTask.agent) ? S.selectedTask.agent : S.composerAgent;
  const effortChoice = ($('#effort-input').classList.contains('hidden') ? $('#effort-select').value : $('#effort-input').value).trim();
  S.composerEfforts[agent] = effortChoice;
  safeStorage('set', 'swe-efforts', JSON.stringify(S.composerEfforts));
  if (S.selectedTask && (S.selectedTask.mode ?? 'pipeline') !== 'pipeline') {
    S.selectedTask.effort = effortChoice || undefined;
  }
};
