/** Pipeline flow panel (SRP: stages, gates and settings only; the diagram lives in flow-diagram.js). */
import { S } from './state.js';
import { api, post } from './api.js';
import { renderFlowDiagram } from './flow-diagram.js';
import { renderRoleAssignments } from './roles-view.js';
import { refresh, render, upsertTask } from './tasks-view.js';
import { showNotice } from './ui.js';
import { $, button, element, icon, svgNode } from './dom.js';
import { GATE_ICONS, stageDisplayName } from './flow-view.js';
import { roleName } from './format.js';
import { selectElement } from './select.js';

export function getWorkflowStageView(stage) {
  const pipelineTask = S.selectedTask && (S.selectedTask.mode ?? 'pipeline') === 'pipeline' ? S.selectedTask : null;
  const result = pipelineTask?.results.find((item) => item.stageId === stage.id);
  const profile = S.state.config.profiles[stage.profile];
  const agent = S.state.agents.find((item) => item.id === profile?.agent);
  const enabled = stage.enabled && !!profile && S.state.config.agents[profile?.agent]?.enabled;
  const status = result?.status || (!enabled ? 'off' : agent?.runnable ? 'ready' : 'blocked');
  const loop = getStageLoopInfo(pipelineTask, stage);
  return { result, profile, agent, enabled, status, loop };
}

/** Loop badge info for a stage: total rounds + whether a correction/replan loop is active now. */
export function getStageLoopInfo(pipelineTask, stage) {
  if (!pipelineTask) return { rounds: 0, active: null, isFixer: false, isReview: false };
  const rounds = Number(pipelineTask.correctionRounds?.[stage.id]) || 0;
  const active = pipelineTask.activeCorrection || null;
  const isReview = !!active && active.reviewStageId === stage.id;
  const isFixer = !!active && active.fixerStageId === stage.id;
  return { rounds, active: isReview || isFixer ? active : null, isFixer, isReview };
}

/** All loop connections to draw: DAG feedback edges for replan (plan-level) and correction (code-level). */
export function getLoopConnections() {
  return [
    { fromRole: 'critic', toRole: 'planner', kind: 'replan', label: 'replanifica' },
    { fromRole: 'auditor', toRole: 'planner', kind: 'replan', label: 'replanifica' },
    { fromRole: 'reconciler', toRole: 'planner', kind: 'replan', label: 'revisa plan' },
    { fromRole: 'reviewer', toRole: 'implementer', kind: 'correction', label: 'corrige' },
    { fromRole: 'security', toRole: 'implementer', kind: 'correction', label: 'corrige' },
    { fromRole: 'unit_tests', toRole: 'implementer', kind: 'correction', label: 'corrige' },
    { fromRole: 'debugger', toRole: 'implementer', kind: 'correction', label: 'corrige' }, // agent-lint-ignore code-no-debugger: id of a pipeline stage, not the statement
  ];
}

export function renderWorkflowStageSettings(stage, index) {
  const row = element('div', 'workflow-stage-settings');
  const gates = element('div', 'gate-controls');
  gates.append(gateSelect(stage, 'human', 'Aprobación'));
  gates.append(gateSelect(stage, 'review', 'Salida'));
  // Up/Down live in the free cell beside the "Salida" gate, inside the same controls grid.
  const stageActions = element('div', 'stage-actions');
  stageActions.append(button([icon('arrow-up'), ' Subir'], 'move-stage', 'move-button', { stage: stage.id, direction: 'up' }));
  stageActions.append(button([icon('arrow-down'), ' Bajar'], 'move-stage', 'move-button', { stage: stage.id, direction: 'down' }));
  gates.append(stageActions);
  const settings = element('details', 'stage-settings');
  settings.open = S.expandedStageSettings.has(stage.id);
  settings.addEventListener('toggle', () => {
    if (settings.open) S.expandedStageSettings.add(stage.id);
    else S.expandedStageSettings.delete(stage.id);
  });
  settings.append(element('summary', '', 'Ajustes de etapa'));
  const settingsBody = element('div', 'stage-settings-body');
  settingsBody.append(gates);
  const options = element('details', 'stage-options'); options.dataset.stage = stage.id;
  options.open = S.expandedStageOptions.has(stage.id);
  options.addEventListener('toggle', () => {
    if (options.open) S.expandedStageOptions.add(stage.id);
    else S.expandedStageOptions.delete(stage.id);
  });
  options.append(element('summary', '', 'Dependencias y ejecución paralela'));
  const optionList = element('div', 'stage-option-list');
  const priorStages = S.state.config.pipeline.slice(0, index);
  if (!priorStages.length) optionList.append(element('small', 'stage-option-hint', 'Primera etapa: no tiene etapas anteriores disponibles.'));
  for (const dependency of priorStages) {
    const label = element('label', 'stage-option-check');
    const checkbox = element('input'); checkbox.type = 'checkbox'; checkbox.checked = stage.dependsOn.includes(dependency.id);
    checkbox.dataset.action = 'toggle-dependency'; checkbox.dataset.stage = stage.id; checkbox.dataset.dependency = dependency.id;
    label.append(checkbox, element('span', '', `${dependency.id} · ${roleName(dependency.role)}`)); optionList.append(label);
  }
  const parallelLabel = element('label', 'stage-option-check parallel-option');
  const parallel = element('input'); parallel.type = 'checkbox'; parallel.checked = stage.parallelSafe;
  parallel.dataset.action = 'toggle-parallel'; parallel.dataset.stage = stage.id;
  parallelLabel.append(parallel, element('span', '', 'Permitir ejecución paralela segura'));
  optionList.append(parallelLabel);
  options.append(optionList);
  settingsBody.append(options);
  settings.append(settingsBody);
  row.append(settings);
  return row;
}

export function getStageGateValue(stage, type) {
  const defaults = S.state?.config?.newChatDefaults;
  const newChatGate = defaults?.gate ?? { human: 'required', consensus: 'optional' };
  const roleGates = defaults?.roleGates ?? { planner: { human: 'optional', consensus: 'optional' } };
  const taskStage = S.selectedTask ? S.selectedTask.pipeline.find((item) => item.id === stage.id) : null;
  if (type !== 'review' && taskStage) {
    // The chat owns this stage: show its snapshot (clicks edit the chat).
    return taskStage.gate?.[type] ?? stage.gate?.[type] ?? 'required';
  }
  if (!S.selectedTask) {
    // No chat open: show this role's new-chat default (clicks edit the defaults).
    return (roleGates?.[stage.role]?.[type] ?? newChatGate?.[type]) ?? stage.gate?.[type] ?? 'required';
  }
  // Chat open but stage not in it (agent/chat) or review: show the global
  // config, which is what clicks edit in that case.
  return stage.gate?.[type] ?? (type === 'review' ? 'optional' : undefined) ?? 'required';
}

/* GATE_ICONS, stageDisplayName and renderStageStatusIcon live in ./js/flow-view.js. */

export function renderFlowCardGates(stage) {
  const grid = element('div', 'flow-card-gates');
  const gateConfigs = [
    { type: 'human', label: 'Aprobación' },
    { type: 'review', label: 'Salida' },
  ];
  const names = {
    human: { required: 'obligatoria', optional: 'opcional', bypass: 'omitida' },
    consensus: { required: 'obligatoria', optional: 'opcional', bypass: 'omitida' },
    review: { required: 'revisar siempre', optional: 'revisar si hay riesgo', bypass: 'nunca revisar' },
  };
  for (const { type, label } of gateConfigs) {
    const val = getStageGateValue(stage, type);
    const btn = element('button', `flow-gate-btn gate-${val}`);
    btn.type = 'button';
    btn.dataset.action = 'cycle-gate';
    btn.dataset.stage = stage.id;
    btn.dataset.gate = type;
    const statusText = names[type]?.[val] || val;
    btn.title = `${label}: ${statusText} (clic para cambiar)`;
    btn.setAttribute('aria-label', `${label}: ${statusText}`);

    const iconSpan = element('span', 'flow-gate-icon-wrap');
    if (GATE_ICONS[val]) iconSpan.append(svgNode(GATE_ICONS[val]));
    const labelSpan = element('span', 'flow-gate-label', label);
    btn.append(iconSpan, labelSpan);

    grid.append(btn);
  }
  return grid;
}

/** In-flight gate cycles, keyed by stage+type: extra clicks while one is pending are dropped. */
const cyclingGates = new Set();

function setGateButtonsBusy(stageId, type, busy) {
  let selector = '';
  try {
    selector = `.flow-gate-btn[data-stage="${CSS.escape(stageId)}"][data-gate="${type}"]`;
  } catch {
    return;
  }
  for (const btn of document.querySelectorAll(selector)) {
    btn.disabled = !!busy;
    btn.classList.toggle('cycling', !!busy);
  }
}

export async function cycleStageGate(stageId, type) {
  const stage = S.state?.config?.pipeline?.find((item) => item.id === stageId);
  if (!stage) return;
  const key = `${stageId}:${type}`;
  if (cyclingGates.has(key)) return;
  const current = getStageGateValue(stage, type);
  const cycle = ['required', 'optional', 'bypass'];
  const nextIdx = (cycle.indexOf(current) + 1) % cycle.length;
  const nextVal = cycle[nextIdx];
  const valNames = type === 'review'
    ? { required: 'revisar siempre', optional: 'revisar si hay riesgo', bypass: 'nunca revisar' }
    : { required: 'obligatoria', optional: 'opcional', bypass: 'omitida' };
  const gateLabels = { human: 'Aprobación', consensus: 'Consenso', review: 'Salida' };
  cyclingGates.add(key);
  setGateButtonsBusy(stageId, type, true);
  try {
    if (!S.selectedTask && type !== 'review') {
      const defaults = S.state.config.newChatDefaults;
      const base = defaults?.gate ?? { human: 'required', consensus: 'optional' };
      const roleGates = defaults?.roleGates ?? { planner: { human: 'optional', consensus: 'optional' } };
      const curr = roleGates[stage.role] ?? base;
      S.state.config = await post('/api/config/new-chat-gate', { human: curr.human, consensus: curr.consensus, [type]: nextVal, role: stage.role });
      showNotice(`${gateLabels[type] || type} (${stageDisplayName(stage)}): ${valNames[nextVal]}.`);
      render();
      return;
    }
    if (S.selectedTask && type !== 'review' && S.selectedTask.pipeline?.some((item) => item.id === stageId)) {
      // A selected chat owns its gates: the click edits the chat (creating its
      // override on first edit), so the buttons always move what they display.
      // Chats whose pipeline lacks this stage (agent/chat) fall through to global.
      const effective = {
        human: getStageGateValue(stage, 'human'),
        consensus: getStageGateValue(stage, 'consensus'),
        [type]: nextVal,
      };
      // Optimistic paint: the task.json round-trip is slow, so show the new
      // color now and confirm with the server right after.
      const rollback = JSON.stringify(S.selectedTask);
      S.selectedTask.gateOverride = { ...effective };
      for (const item of S.selectedTask.pipeline || []) {
        item.gate = { ...effective, ...(item.gate?.review ? { review: item.gate.review } : {}) };
      }
      upsertTask(S.selectedTask);
      render();
      try {
        S.selectedTask = await post(`/api/tasks/${encodeURIComponent(S.selectedTask.id)}/gate`, effective);
        upsertTask(S.selectedTask);
        render();
      } catch (error) {
        S.selectedTask = JSON.parse(rollback);
        showNotice(error.message, true);
        render();
        return;
      }
      showNotice(`${gateLabels[type] || type} (${stageDisplayName(stage)}): ${valNames[nextVal]}.`);
      return;
    }
    const gate = { ...stage.gate, [type]: nextVal };
    await post('/api/config/gate', { stageId, ...gate });
    showNotice(`${gateLabels[type] || type} (${stageDisplayName(stage)}): ${valNames[nextVal]}.`);
    await refresh();
  } finally {
    cyclingGates.delete(key);
    setGateButtonsBusy(stageId, type, false);
  }
}

export function gateSelect(stage, type, label) {
  const select = selectElement('gate-select');
  select.dataset.action = 'set-gate'; select.dataset.stage = stage.id; select.dataset.gate = type;
  select.setAttribute('aria-label', `${label} gate for ${stage.id}`);
  const names = type === 'review'
    ? { required: 'revisar siempre', optional: 'revisar si hay riesgo', bypass: 'nunca revisar' }
    : { required: 'obligatoria', optional: 'opcional', bypass: 'omitida' };
  select.title = type === 'review' ? 'Revisión de la salida de la etapa: aprobar, pedir cambios o editarla antes de seguir. «Si hay riesgo» pausa solo cuando se tocan archivos sensibles o muchos archivos.' : '';
  const current = getStageGateValue(stage, type);
  if (S.selectedTask && type !== 'review' && (S.selectedTask.pipeline || []).some((item) => item.id === stage.id)) select.title = 'Gate de este chat. Solo afecta a esta conversación.';
  for (const value of ['required', 'optional', 'bypass']) {
    const option = element('option', '', `${label}: ${names[value]}`); option.value = value;
    if (current === value) option.selected = true;
    select.append(option);
  }
  return select;
}

/* ---------- workflow diagram (dagre) & profiles CRUD ---------- */

export function renderFlowView() {
  const activeCount = S.state?.config?.pipeline?.filter((stage) => stage.enabled && S.state.config.profiles[stage.profile] && S.state.config.agents[S.state.config.profiles[stage.profile]?.agent]?.enabled).length ?? 0;
  const totalCount = S.state?.config?.pipeline?.length ?? 0;
  const pill = $('#pipeline-state');
  if (pill) pill.textContent = `${activeCount}/${totalCount}`;
  const routingToggle = $('#routing-auto');
  if (routingToggle && document.activeElement !== routingToggle) routingToggle.checked = S.state?.config?.routing?.auto === true;

  const diagramContainer = $('#flow-diagram-container');
  const roleAssignments = $('#role-assignments');
  const diagramBtn = $('#flow-view-diagram-btn');
  const listBtn = $('#flow-view-list-btn');

  if (S.flowViewMode === 'diagram') {
    diagramContainer?.classList.remove('hidden');
    roleAssignments?.classList.add('hidden');
    diagramBtn?.classList.add('active');
    listBtn?.classList.remove('active');
    renderFlowDiagram();
  } else {
    diagramContainer?.classList.add('hidden');
    roleAssignments?.classList.remove('hidden');
    diagramBtn?.classList.remove('active');
    listBtn?.classList.add('active');
    renderRoleAssignments();
  }
}

export async function openStageDialog(mode, stageId) {
  S.stageDialog = { mode, stageId };
  const text = $('#stage-dialog-text'); text.value = '';
  $('#stage-dialog-error').classList.add('hidden');
  $('#stage-dialog-title').textContent = mode === 'edit' ? `Editar la salida de «${stageId}»` : `Pedir cambios a «${stageId}»`;
  $('#stage-dialog-hint').textContent = mode === 'edit'
    ? 'Reescribe la salida a mano. Las etapas siguientes usarán tu versión; la anterior se conserva como versión numerada. Después aprueba para continuar.'
    : 'Describe qué debe cambiar. El agente revisa su trabajo en la misma conversación, y la etapa vuelve a pausarse para que la revises otra vez.';
  $('#submit-stage-dialog').textContent = mode === 'edit' ? 'Guardar edición' : 'Enviar cambios';
  $('#stage-dialog').showModal();
  if (mode === 'edit') {
    text.value = 'Cargando…';
    try {
      const artifact = S.selectedTask.results.find((result) => result.stageId === stageId)?.artifact;
      text.value = (await api(`/api/artifact?taskId=${encodeURIComponent(S.selectedTask.id)}&artifactId=${encodeURIComponent(artifact)}`)).content;
    } catch (error) { text.value = ''; $('#stage-dialog-error').textContent = error.message; $('#stage-dialog-error').classList.remove('hidden'); }
  }
  text.focus();
}
