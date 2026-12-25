import { S } from './state.js';
import { $, element, icon, button, svgNode } from './dom.js';
import { roleName, statusClass, displayStatus } from './format.js';
import { selectElement } from './select.js';
import { hasLogo, providerLogo } from './brand-logos.js';

export const GATE_ICONS = {
  required: '<svg class="flow-gate-icon" viewBox="0 0 24 24" width="9" height="9" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="9"/><polyline points="8 12 11 15 16 9"/></svg>',
  optional: '<svg class="flow-gate-icon" viewBox="0 0 24 24" width="9" height="9" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="9"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
  bypass: '<svg class="flow-gate-icon" viewBox="0 0 24 24" width="9" height="9" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="9"/><line x1="5.6" y1="5.6" x2="18.4" y2="18.4"/></svg>',
};

/** A model badge: the harness's brand icon, then the model name. */
export function modelBadgeElement(profile, modelName) {
  const badge = element('span', 'flow-card-model-badge');
  const brand = S.AGENT_BRAND?.[profile?.agent];
  if (hasLogo(brand)) badge.append(providerLogo(brand, 'badge-brand-icon'));
  badge.append(element('span', 'badge-model-name', modelName));
  return badge;
}

export function stageDisplayName(stage) {
  const map = {
    planning: 'Planificación',
    critique: 'Crítica',
    consensus: 'Consenso',
    'architecture-audit': 'Auditoría',
    implementation: 'Implementación',
    'unit-tests': 'Pruebas Unitarias',
    debugger: 'Depuración', // agent-lint-ignore code-no-debugger: id of a pipeline stage, not the statement
    'final-review': 'Revisión Final',
    'security-review': 'Seguridad',
  };
  return map[stage.id] || roleName(stage.role) || stage.id;
}

export function renderStageStatusIcon(view, stage) {
  const el = element('span', `flow-card-status-icon ${view.status}`);
  if (!stage.enabled) {
    el.classList.add('disabled');
    el.title = 'Desactivada';
    el.append(svgNode('<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9" stroke-dasharray="3 3"/></svg>'));
    return el;
  }
  switch (view.status) {
    case 'completed':
      el.classList.add('completed');
      el.title = 'Completada';
      el.append(svgNode('<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>'));
      break;
    case 'running':
      el.classList.add('running');
      el.title = 'En curso / Trabajando';
      el.append(svgNode('<svg class="spin-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="9" stroke-opacity="0.25"/><path d="M12 3a9 9 0 0 1 9 9" stroke="currentColor"/></svg>'));
      break;
    case 'awaiting_approval':
      el.classList.add('awaiting_approval');
      el.title = 'Esperando aprobación';
      el.append(svgNode('<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 15"/></svg>'));
      break;
    case 'failed':
      el.classList.add('failed');
      el.title = 'Error / Fallida';
      el.append(svgNode('<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="9"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>'));
      break;
    case 'blocked':
      el.classList.add('blocked');
      el.title = 'Bloqueada';
      el.append(svgNode('<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><line x1="5" y1="5" x2="19" y2="19"/></svg>'));
      break;
    case 'ready':
    default:
      el.classList.add('ready');
      el.title = 'Lista';
      el.append(svgNode('<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="8"/></svg>'));
      break;
  }
  return el;
}

export function createFlowController({
  getState,
  getSelectedTask,
  getFlowViewMode,
  setFlowViewMode,
  getExpandedSettings,
  getExpandedOptions,
  post,
  showNotice,
  refresh,
  upsertTask,
  renderModelSelect,
  renderEffortControl,
  configModelForRole,
  configEffortForRole,
  agentLabel,
}) {
  function getWorkflowStageView(stage) {
    const selectedTask = getSelectedTask();
    const state = getState();
    const pipelineTask = selectedTask && (selectedTask.mode ?? 'pipeline') === 'pipeline' ? selectedTask : null;
    const result = pipelineTask?.results.find((item) => item.stageId === stage.id);
    const profile = state.config.profiles[stage.profile];
    const agent = state.agents.find((item) => item.id === profile?.agent);
    const enabled = stage.enabled && !!profile && state.config.agents[profile?.agent]?.enabled;
    const status = result?.status || (!enabled ? 'off' : agent?.runnable ? 'ready' : 'blocked');
    return { result, profile, agent, enabled, status };
  }

  function getStageGateValue(stage, type) {
    const state = getState();
    const selectedTask = getSelectedTask();
    const defaults = state?.config?.newChatDefaults;
    const newChatGate = defaults?.gate ?? { human: 'required', consensus: 'optional' };
    const roleGates = defaults?.roleGates ?? { planner: { human: 'optional', consensus: 'optional' } };
    const taskStage = selectedTask ? selectedTask.pipeline.find((item) => item.id === stage.id) : null;
    const own = type === 'review' ? undefined : taskStage ? taskStage.gate[type] : (roleGates?.[stage.role]?.[type] ?? newChatGate?.[type]);
    return own ?? stage.gate?.[type] ?? (type === 'review' ? 'optional' : undefined) ?? 'required';
  }

  function renderWorkflowStageSettings(stage, index) {
    const state = getState();
    const expandedStageSettings = getExpandedSettings();
    const expandedStageOptions = getExpandedOptions();
    const row = element('div', 'workflow-stage-settings');
    const gates = element('div', 'gate-controls');
    gates.append(gateSelect(stage, 'human', 'Aprobación'));
    gates.append(gateSelect(stage, 'consensus', 'Consenso'));
    gates.append(gateSelect(stage, 'review', 'Salida'));

    const stageActions = element('div', 'stage-actions');
    stageActions.append(button([icon('arrow-up'), ' Subir'], 'move-stage', 'move-button', { stage: stage.id, direction: 'up' }));
    stageActions.append(button([icon('arrow-down'), ' Bajar'], 'move-stage', 'move-button', { stage: stage.id, direction: 'down' }));
    gates.append(stageActions);

    const settings = element('details', 'stage-settings');
    settings.open = expandedStageSettings.has(stage.id);
    settings.addEventListener('toggle', () => {
      if (settings.open) expandedStageSettings.add(stage.id);
      else expandedStageSettings.delete(stage.id);
    });
    settings.append(element('summary', '', 'Ajustes de etapa'));
    const settingsBody = element('div', 'stage-settings-body');
    settingsBody.append(gates);

    const options = element('details', 'stage-options');
    options.dataset.stage = stage.id;
    options.open = expandedStageOptions.has(stage.id);
    options.addEventListener('toggle', () => {
      if (options.open) expandedStageOptions.add(stage.id);
      else expandedStageOptions.delete(stage.id);
    });
    options.append(element('summary', '', 'Dependencias y ejecución paralela'));
    const optionList = element('div', 'stage-option-list');
    const priorStages = state.config.pipeline.slice(0, index);
    if (!priorStages.length) optionList.append(element('small', 'stage-option-hint', 'Primera etapa: no tiene etapas anteriores disponibles.'));
    for (const dependency of priorStages) {
      const label = element('label', 'stage-option-check');
      const checkbox = element('input');
      checkbox.type = 'checkbox';
      checkbox.checked = stage.dependsOn.includes(dependency.id);
      checkbox.dataset.action = 'toggle-dependency';
      checkbox.dataset.stage = stage.id;
      checkbox.dataset.dependency = dependency.id;
      label.append(checkbox, element('span', '', `${dependency.id} · ${roleName(dependency.role)}`));
      optionList.append(label);
    }
    const parallelLabel = element('label', 'stage-option-check parallel-option');
    const parallel = element('input');
    parallel.type = 'checkbox';
    parallel.checked = stage.parallelSafe;
    parallel.dataset.action = 'toggle-parallel';
    parallel.dataset.stage = stage.id;
    parallelLabel.append(parallel, element('span', '', 'Permitir ejecución paralela segura'));
    optionList.append(parallelLabel);
    options.append(optionList);
    settingsBody.append(options);
    settings.append(settingsBody);
    row.append(settings);
    return row;
  }

  function renderFlowCardGates(stage) {
    const grid = element('div', 'flow-card-gates');
    const gateConfigs = [
      { type: 'human', label: 'Aprobación' },
      { type: 'consensus', label: 'Consenso' },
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

  async function cycleStageGate(stageId, type) {
    const state = getState();
    let selectedTask = getSelectedTask();
    const stage = state?.config?.pipeline?.find((item) => item.id === stageId);
    if (!stage) return;
    const current = getStageGateValue(stage, type);
    const cycle = ['required', 'optional', 'bypass'];
    const nextIdx = (cycle.indexOf(current) + 1) % cycle.length;
    const nextVal = cycle[nextIdx];
    const valNames = type === 'review'
      ? { required: 'revisar siempre', optional: 'revisar si hay riesgo', bypass: 'nunca revisar' }
      : { required: 'obligatoria', optional: 'opcional', bypass: 'omitida' };
    const gateLabels = { human: 'Aprobación', consensus: 'Consenso', review: 'Salida' };
    if (!selectedTask && type !== 'review') {
      const defaults = state.config.newChatDefaults;
      const base = defaults?.gate ?? { human: 'required', consensus: 'optional' };
      const roleGates = defaults?.roleGates ?? { planner: { human: 'optional', consensus: 'optional' } };
      const curr = roleGates[stage.role] ?? base;
      state.config = await post('/api/config/new-chat-gate', { human: curr.human, consensus: curr.consensus, [type]: nextVal, role: stage.role });
      showNotice(`${gateLabels[type] || type} (${stageDisplayName(stage)}): ${valNames[nextVal]}.`);
      renderFlowView();
      return;
    }
    if (selectedTask?.gateOverride && type !== 'review') {
      const own = { human: selectedTask.gateOverride.human, consensus: selectedTask.gateOverride.consensus, [type]: nextVal };
      selectedTask = await post(`/api/tasks/${encodeURIComponent(selectedTask.id)}/gate`, own);
      upsertTask(selectedTask);
      showNotice(`${gateLabels[type] || type} (${stageDisplayName(stage)}): ${valNames[nextVal]}.`);
      renderFlowView();
      return;
    }
    const gate = { ...stage.gate, [type]: nextVal };
    await post('/api/config/gate', { stageId, ...gate });
    showNotice(`${gateLabels[type] || type} (${stageDisplayName(stage)}): ${valNames[nextVal]}.`);
    await refresh();
  }

  function gateSelect(stage, type, label) {
    const select = selectElement('gate-select');
    select.dataset.action = 'set-gate';
    select.dataset.stage = stage.id;
    select.dataset.gate = type;
    select.setAttribute('aria-label', `${label} gate for ${stage.id}`);
    const names = type === 'review'
      ? { required: 'revisar siempre', optional: 'revisar si hay riesgo', bypass: 'nunca revisar' }
      : { required: 'obligatoria', optional: 'opcional', bypass: 'omitida' };
    select.title = type === 'review'
      ? 'Revisión de la salida de la etapa: aprobar, pedir cambios o editarla antes de seguir.'
      : '';
    const current = getStageGateValue(stage, type);
    if (getSelectedTask()) select.title = 'Gate de este chat. Solo afecta a esta conversación.';
    for (const value of ['required', 'optional', 'bypass']) {
      const option = element('option', '', `${label}: ${names[value]}`);
      option.value = value;
      if (current === value) option.selected = true;
      select.append(option);
    }
    return select;
  }

  function renderRoleAssignments() {
    const root = $('#role-assignments');
    const state = getState();
    if (!root || !state?.config) return;
    root.replaceChildren();
    const roles = Object.keys(state.config.roleProfiles);
    const firstStageIndex = (role) => state.config.pipeline.findIndex((stage) => stage.role === role);
    roles.sort((left, right) => {
      const leftIndex = firstStageIndex(left);
      const rightIndex = firstStageIndex(right);
      if (leftIndex < 0 && rightIndex < 0) return 0;
      if (leftIndex < 0) return 1;
      if (rightIndex < 0) return -1;
      return leftIndex - rightIndex;
    });
    const activeCount = state.config.pipeline.filter((stage) => stage.enabled && state.config.profiles[stage.profile] && state.config.agents[state.config.profiles[stage.profile]?.agent]?.enabled).length;
    const pill = $('#pipeline-state');
    if (pill) pill.textContent = `${activeCount}/${state.config.pipeline.length}`;

    for (const role of roles) {
      const selectedId = state.config.roleProfiles[role];
      const selectedProfile = state.profiles.find((profile) => profile.id === selectedId);
      if (!selectedProfile) continue;
      const roleStages = state.config.pipeline.map((stage, index) => ({ stage, index })).filter(({ stage }) => stage.role === role);
      const byAgent = new Map();
      for (const profile of state.profiles) {
        const group = profile.agent;
        const existing = byAgent.get(group);
        const score = (candidate) => (candidate.id === selectedId ? 100 : 0) + (candidate.roles.includes(role) ? 10 : 0) + (candidate.id.includes(role) ? 5 : 0);
        if (!existing || score(profile) > score(existing)) byAgent.set(group, profile);
      }
      const row = element('div', 'role-assignment-row');
      const heading = element('div', 'role-assignment-top');
      const headingCopy = element('div', 'role-heading-copy');
      const roleLabel = element('strong', '', roleName(role));
      const roleStateText = roleStages.length === 1
        ? `${roleStages[0].stage.id} · ${agentLabel(selectedProfile)}`
        : `${roleStages.length ? `${roleStages.length} etapas` : 'Sin etapas'} · ${agentLabel(selectedProfile)}`;
      const roleState = element('small', 'role-state', roleStateText);
      headingCopy.append(roleLabel, roleState);
      const mainStageControls = element('div', 'role-main-stage-controls');
      for (const { stage } of roleStages) {
        const view = getWorkflowStageView(stage);
        const stageControl = element('div', 'role-main-stage-control');
        if (roleStages.length > 1) stageControl.append(element('small', 'role-stage-name', stage.id));
        stageControl.append(element('span', `status-tag ${statusClass(view.status)}`, displayStatus(view.status)));
        const toggle = element('input', 'agent-toggle tiny-toggle');
        toggle.type = 'checkbox';
        toggle.checked = stage.enabled;
        toggle.dataset.action = 'toggle-stage';
        toggle.dataset.stage = stage.id;
        toggle.setAttribute('aria-label', `${toggle.checked ? 'Desactivar' : 'Activar'} solo la etapa ${stage.id}`);
        toggle.title = `Pausar o activar ${stage.id}`;
        stageControl.append(toggle);
        mainStageControls.append(stageControl);
      }
      heading.append(headingCopy, mainStageControls);
      const settings = element('div', 'role-settings');
      const select = selectElement('role-select role-assignment-select');
      select.dataset.action = 'set-role-profile';
      select.dataset.role = role;
      for (const profile of byAgent.values()) {
        const option = element('option', '', agentLabel(profile));
        option.value = profile.id;
        if (profile.id === selectedId) option.selected = true;
        select.append(option);
      }
      select.setAttribute('aria-label', `Harness para el rol ${roleName(role)}`);
      const model = renderModelSelect(role, selectedProfile.agent, configModelForRole(role, selectedProfile), selectedProfile.provider);
      settings.append(select, model);
      const effort = renderEffortControl(role, selectedProfile.agent, configModelForRole(role, selectedProfile), configEffortForRole(role, selectedProfile));
      if (effort) settings.append(effort);

      const stageList = element('div', 'role-stage-list');
      for (const { stage, index } of roleStages) stageList.append(renderWorkflowStageSettings(stage, index));
      row.append(heading, settings, stageList);
      root.append(row);
    }
  }

  function renderFlowDiagram() {
    const container = $('#flow-diagram-container');
    const viewport = $('#flow-diagram-viewport');
    const svg = $('#flow-diagram-svg');
    const nodesRoot = $('#flow-diagram-nodes');
    const state = getState();
    if (!container || !svg || !nodesRoot || !state?.config?.pipeline) return;

    svg.replaceChildren();
    nodesRoot.replaceChildren();

    const pipeline = state.config.pipeline;
    if (!pipeline.length) {
      nodesRoot.append(element('p', 'empty-copy', 'No hay etapas configuradas en el flujo.'));
      return;
    }

    if (typeof window.dagre === 'undefined') {
      nodesRoot.append(element('p', 'empty-copy', 'Librería de diagramas (dagre) no disponible. Mostrando vista de lista.'));
      renderRoleAssignments();
      return;
    }

    if (!container._resizeObserved && typeof ResizeObserver !== 'undefined') {
      container._resizeObserved = true;
      new ResizeObserver((entries) => {
        for (const entry of entries) {
          const w = Math.round(entry.contentRect.width);
          if (w > 0 && Math.abs(w - (container._lastWidth || 0)) > 4) {
            container._lastWidth = w;
            if (getFlowViewMode() === 'diagram') renderFlowDiagram();
          }
        }
      }).observe(container);
    }

    const containerWidth = Math.max(container.clientWidth || 360, 300);
    const leftMargin = 12;
    const loopTrackWidth = 40;
    const rightMargin = 8;
    const nodeWidth = Math.max(240, containerWidth - leftMargin - loopTrackWidth - rightMargin);
    const nodeHeight = 52;

    const g = new window.dagre.graphlib.Graph();
    g.setGraph({ rankdir: 'TB', nodesep: 16, ranksep: 28, marginx: leftMargin, marginy: 16 });
    g.setDefaultEdgeLabel(() => ({}));

    pipeline.forEach((stage, index) => {
      g.setNode(stage.id, { label: stage.id, width: nodeWidth, height: nodeHeight, stage, index });
    });

    pipeline.forEach((stage, index) => {
      if (stage.dependsOn && stage.dependsOn.length > 0) {
        for (const dep of stage.dependsOn) {
          if (g.hasNode(dep)) g.setEdge(dep, stage.id);
        }
      } else if (index > 0) {
        const prev = pipeline[index - 1];
        if (g.hasNode(prev.id)) g.setEdge(prev.id, stage.id);
      }
    });

    window.dagre.layout(g);

    const graphMeta = g.graph();
    const graphHeight = Math.max(graphMeta?.height || 360, 360);

    if (viewport) {
      viewport.style.width = '100%';
      viewport.style.height = `${graphHeight}px`;
      viewport.style.transform = 'none';
      container.style.height = `${graphHeight + 36}px`;
    } else {
      container.style.height = `${graphHeight + 36}px`;
    }
    container.style.overflowX = 'hidden';

    svg.setAttribute('width', '100%');
    svg.setAttribute('height', `${graphHeight}`);
    svg.setAttribute('viewBox', `0 0 ${containerWidth} ${graphHeight}`);
    svg.style.width = '100%';
    svg.style.height = `${graphHeight}px`;

    nodesRoot.style.width = '100%';
    nodesRoot.style.height = `${graphHeight}px`;

    const defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
    const marker = document.createElementNS('http://www.w3.org/2000/svg', 'marker');
    marker.setAttribute('id', 'flow-arrow');
    marker.setAttribute('viewBox', '0 0 10 10');
    marker.setAttribute('refX', '8');
    marker.setAttribute('refY', '5');
    marker.setAttribute('markerWidth', '6');
    marker.setAttribute('markerHeight', '6');
    marker.setAttribute('orient', 'auto-start-reverse');
    const arrowPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    arrowPath.setAttribute('d', 'M 0 1.5 L 8 5 L 0 8.5 z');
    arrowPath.setAttribute('fill', 'var(--accent, #60a5fa)');
    marker.append(arrowPath);
    defs.append(marker);
    svg.append(defs);

    g.edges().forEach((e) => {
      const edgeData = g.edge(e);
      const points = edgeData?.points;
      if (!points || !points.length) return;

      let d = `M ${points[0].x} ${points[0].y}`;
      if (points.length === 3) {
        d += ` Q ${points[1].x} ${points[1].y} ${points[2].x} ${points[2].y}`;
      } else if (points.length >= 4) {
        d += ` C ${points[1].x} ${points[1].y}, ${points[2].x} ${points[2].y}, ${points[3].x} ${points[3].y}`;
        for (let i = 4; i < points.length; i++) d += ` L ${points[i].x} ${points[i].y}`;
      } else {
        for (let i = 1; i < points.length; i++) d += ` L ${points[i].x} ${points[i].y}`;
      }

      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d);
      path.setAttribute('class', 'flow-edge-path');
      path.setAttribute('marker-end', 'url(#flow-arrow)');
      path.dataset.source = e.v;
      path.dataset.target = e.w;
      svg.append(path);
    });

    g.nodes().forEach((nodeId) => {
      const node = g.node(nodeId);
      if (!node) return;
      const stage = node.stage;
      const view = getWorkflowStageView(stage);

      const card = element('div', `flow-node-card role-${stage.role} ${view.status}${!stage.enabled ? ' disabled' : ''}`);
      card.id = `flow-node-${stage.id}`;
      card.dataset.stageId = stage.id;
      card.style.left = `${node.x - node.width / 2}px`;
      card.style.top = `${node.y - node.height / 2}px`;
      card.style.width = `${node.width}px`;
      card.style.height = `${node.height}px`;

      const dragHandle = element('span', 'flow-card-drag-handle');
      dragHandle.append(svgNode('<svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><circle cx="8" cy="6" r="1.5"/><circle cx="16" cy="6" r="1.5"/><circle cx="8" cy="12" r="1.5"/><circle cx="16" cy="12" r="1.5"/><circle cx="8" cy="18" r="1.5"/><circle cx="16" cy="18" r="1.5"/></svg>'));
      dragHandle.title = 'Arrastra para reordenar en el flujo';

      const statusIcon = renderStageStatusIcon(view, stage);
      const labelEl = element('strong', 'flow-card-label', stageDisplayName(stage));

      const selectedProfile = state.config.profiles[stage.profile];
      const modelName = configModelForRole(stage.role, selectedProfile) || selectedProfile?.model || 'Auto';
      const modelBadge = modelBadgeElement(selectedProfile, modelName);
      modelBadge.title = `Modelo asignado a ${stageDisplayName(stage)}: ${modelName}. Arrastra para reasignar a otra etapa.`;
      modelBadge.setAttribute('draggable', 'true');
      modelBadge.dataset.model = modelName;
      modelBadge.dataset.role = stage.role;
      modelBadge.dataset.stage = stage.id;

      const toggle = element('input', 'agent-toggle tiny-toggle');
      toggle.type = 'checkbox';
      toggle.checked = stage.enabled;
      toggle.dataset.action = 'toggle-stage';
      toggle.dataset.stage = stage.id;
      toggle.title = `${stage.enabled ? 'Pausar' : 'Activar'} ${stageDisplayName(stage)}`;
      toggle.setAttribute('aria-label', `${stage.enabled ? 'Pausar' : 'Activar'} etapa ${stage.id}`);

      const body = element('div', 'flow-card-body');
      const header = element('div', 'flow-card-header');
      const headerLeft = element('div', 'flow-card-header-left');
      headerLeft.append(labelEl);
      header.append(headerLeft, modelBadge);

      const footer = element('div', 'flow-card-footer');
      const footerSpacer = element('span', 'flow-card-footer-spacer');
      const gatesGrid = renderFlowCardGates(stage);
      footer.append(footerSpacer, gatesGrid, toggle);

      body.append(header, footer);
      card.append(statusIcon, body, dragHandle);

      card.addEventListener('mouseenter', () => {
        for (const p of svg.querySelectorAll('.flow-edge-path, .flow-loop-path')) {
          if (p.dataset.source === stage.id || p.dataset.target === stage.id) p.classList.add('active');
        }
      });
      card.addEventListener('mouseleave', () => {
        for (const p of svg.querySelectorAll('.flow-edge-path.active, .flow-loop-path.active')) {
          if (!p.classList.contains('loop-active-always')) p.classList.remove('active');
        }
      });

      card.addEventListener('click', (e) => {
        if (e.target.closest('.flow-card-drag-handle, .agent-toggle, .flow-card-model-badge, .flow-gate-btn, .flow-card-gates')) return;
        setFlowViewMode('list');
        getExpandedSettings().add(stage.id);
        getExpandedOptions().add(stage.id);
        renderFlowView();
        const row = document.querySelector(`.role-assignment-row [data-stage="${stage.id}"]`)?.closest('.role-assignment-row');
        if (row) row.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });

      nodesRoot.append(card);
    });
  }

  function renderFlowView() {
    const state = getState();
    const activeCount = state?.config?.pipeline?.filter((stage) => stage.enabled && state.config.profiles[stage.profile] && state.config.agents[state.config.profiles[stage.profile]?.agent]?.enabled).length ?? 0;
    const totalCount = state?.config?.pipeline?.length ?? 0;
    const pill = $('#pipeline-state');
    if (pill) pill.textContent = `${activeCount}/${totalCount}`;

    const diagramContainer = $('#flow-diagram-container');
    const roleAssignments = $('#role-assignments');
    const diagramBtn = $('#flow-view-diagram-btn');
    const listBtn = $('#flow-view-list-btn');

    if (getFlowViewMode() === 'diagram') {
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

  return {
    getWorkflowStageView,
    getStageGateValue,
    renderWorkflowStageSettings,
    renderFlowCardGates,
    cycleStageGate,
    gateSelect,
    renderRoleAssignments,
    renderFlowDiagram,
    renderFlowView,
  };
}
