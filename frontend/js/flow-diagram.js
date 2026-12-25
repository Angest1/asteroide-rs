/** Pipeline DAG diagram (SRP: layered layout that always fits the panel width). */
import { S } from './state.js';
import { post } from './api.js';
import { configModelForRole } from './composer.js';
import { showNotice } from './ui.js';
import { getLoopConnections, getWorkflowStageView, renderFlowCardGates, renderFlowView } from './workflow.js';
import { $, element } from './dom.js';
import { activeLoopDescription } from './format.js';
import { modelBadgeElement, renderStageStatusIcon, stageDisplayName } from './flow-view.js';

export function renderFlowDiagram() {
  const container = $('#flow-diagram-container');
  const viewport = $('#flow-diagram-viewport');
  const svg = $('#flow-diagram-svg');
  const nodesRoot = $('#flow-diagram-nodes');
  if (!container || !svg || !nodesRoot || !S.state?.config?.pipeline) return;

  svg.replaceChildren();
  nodesRoot.replaceChildren();

  const pipeline = S.state.config.pipeline;
  if (!pipeline.length) {
    nodesRoot.append(element('p', 'empty-copy', 'No hay etapas configuradas en el flujo.'));
    return;
  }

  // Observe container size changes so the diagram always fills available width
  // and height (re-layout when either dimension meaningfully changes).
  if (!container._resizeObserved && typeof ResizeObserver !== 'undefined') {
    container._resizeObserved = true;
    new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.round(entry.contentRect.width);
        const h = Math.round(entry.contentRect.height);
        if (w > 0 && (Math.abs(w - (container._lastWidth || 0)) > 4 || Math.abs(h - (container._lastHeight || 0)) > 4)) {
          container._lastWidth = w;
          container._lastHeight = h;
          if (S.flowViewMode === 'diagram') renderFlowDiagram();
        }
      }
    }).observe(container);
  }

  const containerWidth = Math.max(container.clientWidth || 360, 300);
  const loopTrackWidth = 28;
  const rightMargin = 8;
  const columnGap = 12;
  const minColumnWidth = 250;

  // Layering: a stage sits one rank below its deepest dependency, so stages that depend on the same one share a rank
  // (they can run side by side). A stage without dependencies follows the previous one, as the runner does.
  const order = new Map(pipeline.map((stage, index) => [stage.id, index]));
  const dependenciesOf = (stage, index) => (stage.dependsOn?.length
    ? stage.dependsOn.filter((id) => order.has(id) && order.get(id) < index)
    : index > 0 ? [pipeline[index - 1].id] : []);
  const rankOf = new Map();
  pipeline.forEach((stage, index) => {
    rankOf.set(stage.id, dependenciesOf(stage, index).reduce((rank, id) => Math.max(rank, (rankOf.get(id) ?? -1) + 1), 0));
  });
  const ranks = [];
  for (const stage of pipeline) (ranks[rankOf.get(stage.id)] ??= []).push(stage);

  // Each rank is one row whose width is shared by its stages, so the diagram is never wider than the panel. When the
  // panel is too narrow for readable columns, the stages of that rank are stacked instead.
  const visualRows = [];
  for (const stagesInRank of ranks.filter(Boolean)) {
    const columns = stagesInRank.length;
    const columnWidth = (containerWidth - 12 - loopTrackWidth - rightMargin - (columns - 1) * columnGap) / columns;
    if (columns === 1 || columnWidth >= minColumnWidth) visualRows.push(stagesInRank);
    else for (const stage of stagesInRank) visualRows.push([stage]);
  }
  const rowOf = new Map();
  visualRows.forEach((row, rowIndex) => row.forEach((stage) => rowOf.set(stage.id, rowIndex)));
  // Lines show the flow that will actually run: a disabled stage is skipped by the runner, so an active stage is
  // connected to the nearest ACTIVE stages behind its dependencies, and a disabled stage has no lines at all.
  const activeSources = (stage, index, seen = new Set()) => dependenciesOf(stage, index).flatMap((id) => {
    if (seen.has(id)) return [];
    seen.add(id);
    const dependency = pipeline[order.get(id)];
    return dependency.enabled ? [id] : activeSources(dependency, order.get(id), seen);
  });
  const edges = [];
  pipeline.forEach((stage, index) => {
    if (!stage.enabled) return;
    for (const source of new Set(activeSources(stage, index))) edges.push({ v: source, w: stage.id, rail: rowOf.get(stage.id) !== rowOf.get(source) + 1 });
  });
  // An edge that jumps over a row runs along a rail in the left margin instead of crossing the cards in between.
  const railEdges = edges.filter((edge) => edge.rail);
  const leftMargin = railEdges.length ? 14 + Math.min(railEdges.length, 4) * 6 : 12;
  const rowWidth = containerWidth - leftMargin - loopTrackWidth - rightMargin;
  // Grow nodes and gaps to fill the available vertical space, so the viewport
  // uses the whole drawer height instead of leaving empty room below.
  // Nodes take priority (bigger cards/buttons); gaps fill with the remainder;
  // any leftover becomes symmetric top/bottom margin (content stays centered).
  const marginBase = 16;
  const marginYInit = marginBase;
  let nodeHeight = 56;
  let rankSep = 26;
  let marginY = marginYInit;
  const availH = container.clientHeight >= 260 ? container.clientHeight : 0;
  const stageCount = visualRows.length;
  const stageGaps = Math.max(stageCount - 1, 0);
  if (availH > 0) {
    const baseTotal = stageCount * nodeHeight + stageGaps * rankSep + marginBase * 2;
    if (baseTotal < availH) {
      const minGap = 12;
      const maxNode = 68;
      const maxGap = 85;
      nodeHeight = Math.max(56, Math.min(maxNode, (availH - marginBase * 2 - stageGaps * minGap) / Math.max(stageCount, 1)));
      rankSep = stageGaps > 0
        ? Math.min(maxGap, Math.max(minGap, (availH - marginBase * 2 - stageCount * nodeHeight) / stageGaps))
        : rankSep;
      const used = stageCount * nodeHeight + stageGaps * rankSep + marginBase * 2;
      if (used < availH) marginY = marginBase + (availH - used) / 2;
    } else if (baseTotal > availH && stageGaps > 0) {
      // Too tall for the panel: tighten margins and gaps first, so the last stage is not cut when it can still fit.
      marginY = 8;
      rankSep = Math.max(10, Math.min(rankSep, (availH - marginY * 2 - stageCount * nodeHeight) / stageGaps));
    }
  }
  const roomy = nodeHeight >= 62;

  // Node geometry: `x`/`y` are the card centre, like the previous layout engine reported them.
  const nodes = new Map();
  visualRows.forEach((row, rowIndex) => {
    const width = (rowWidth - (row.length - 1) * columnGap) / row.length;
    row.forEach((stage, column) => {
      nodes.set(stage.id, {
        stage, width, height: nodeHeight,
        x: leftMargin + column * (width + columnGap) + width / 2,
        y: marginY + rowIndex * (nodeHeight + rankSep) + nodeHeight / 2,
      });
    });
  });
  const graphHeight = Math.max(Math.ceil(marginY * 2 + stageCount * nodeHeight + stageGaps * rankSep), 360);

  if (viewport) {
    viewport.style.width = '100%';
    viewport.style.height = `${graphHeight}px`;
    viewport.style.transform = 'none';
  }
  // The container itself stays flexible (CSS flex:1) so it always fills the
  // drawer height; the inner viewport keeps the laid-out graph height and the
  // container scrolls when the graph is taller than the visible area.
  container.style.height = '';
  container.style.overflowX = 'hidden';

  svg.setAttribute('width', '100%');
  svg.setAttribute('height', `${graphHeight}`);
  svg.setAttribute('viewBox', `0 0 ${containerWidth} ${graphHeight}`);
  svg.style.width = '100%';
  svg.style.height = `${graphHeight}px`;

  nodesRoot.style.width = '100%';
  nodesRoot.style.height = `${graphHeight}px`;

  // 1. Render downstream edges
  edges.forEach((e) => {
    const source = nodes.get(e.v);
    const target = nodes.get(e.w);
    if (!source || !target) return;
    let d;
    if (e.rail) {
      // Out of the source's left side, down the rail, into the target's left side.
      const railX = Math.max(4, leftMargin - 8 - railEdges.indexOf(e) * 6);
      const sourceLeft = Math.round(source.x - source.width / 2);
      const targetLeft = Math.round(target.x - target.width / 2);
      const radius = Math.min(6, Math.abs(target.y - source.y) / 2);
      d = `M ${sourceLeft} ${Math.round(source.y)} H ${railX + radius} Q ${railX} ${Math.round(source.y)} ${railX} ${Math.round(source.y + radius)}`
        + ` V ${Math.round(target.y - radius)} Q ${railX} ${Math.round(target.y)} ${railX + radius} ${Math.round(target.y)} H ${targetLeft}`;
    } else {
      const startY = Math.round(source.y + source.height / 2);
      const endY = Math.round(target.y - target.height / 2);
      const midY = (startY + endY) / 2;
      d = `M ${Math.round(source.x)} ${startY} C ${Math.round(source.x)} ${midY}, ${Math.round(target.x)} ${midY}, ${Math.round(target.x)} ${endY}`;
    }

    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('class', 'flow-edge-path');
    path.setAttribute('d', d);
    path.dataset.source = e.v;
    path.dataset.target = e.w;
    svg.append(path);
  });

  // 2. Render feedback loopback edges: replan (plan-level) + correction (code-level).
  // Visible connections with arrow + label so the new flow is noticeable in the diagram.
  const selectedTask = S.selectedTask && (S.selectedTask.mode ?? 'pipeline') === 'pipeline' ? S.selectedTask : null;
  const curTask = selectedTask || (S.state.tasks || []).find((t) => t.id === S.selectedTaskId);
  const loopSpecs = getLoopConnections().map((spec, index) => ({ ...spec, offset: 10 + (index % 3) * 6 }));

  loopSpecs.forEach((spec) => {
    const fromStage = pipeline.find((s) => s.role === spec.fromRole);
    const toStage = pipeline.find((s) => s.role === spec.toRole);
    if (!fromStage || !toStage || fromStage.id === toStage.id) return;

    const fromNode = nodes.get(fromStage.id);
    const toNode = nodes.get(toStage.id);
    if (!fromNode || !toNode || toNode.y >= fromNode.y) return;

    const x1 = Math.round(fromNode.x + fromNode.width / 2);
    const y1 = Math.round(fromNode.y);
    const x2 = Math.round(toNode.x + toNode.width / 2);
    const y2 = Math.round(toNode.y);
    const arcX = Math.round(Math.max(x1, x2) + spec.offset);

    // Lateral bezier arc from source right edge to target right edge
    const d = `M ${x1} ${y1} C ${arcX} ${y1}, ${arcX} ${y2}, ${x2} ${y2}`;

    // Active when the backend reports this exact loop, or when the UX hints at it
    // (awaiting approval on the review side / running on the fixer side).
    const backendActive = curTask?.activeCorrection
      && curTask.activeCorrection.reviewStageId === fromStage.id
      && curTask.activeCorrection.fixerStageId === toStage.id;
    const rounds = Number(curTask?.correctionRounds?.[fromStage.id]) || 0;
    const isAwaitingApproval = curTask && curTask.status === 'awaiting_approval' && (
      curTask.currentStage === fromStage.id ||
      (curTask.approvals || []).some((a) => a.status === 'pending' && (a.stageId === fromStage.id || a.kind === 'stage-output'))
    );
    const isRevisionActive = curTask && curTask.status === 'running' && curTask.currentStage === toStage.id && (curTask.turn > 1 || (curTask.results && curTask.results.filter((r) => r.role === toStage.role).length > 1));
    const isLoopActive = Boolean(backendActive || isAwaitingApproval || isRevisionActive);

    const loopPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    loopPath.setAttribute('class', `flow-loop-path loop-${spec.kind} ${isLoopActive ? 'active' : 'idle'}`);
    loopPath.setAttribute('d', d);
    loopPath.dataset.source = fromStage.id;
    loopPath.dataset.target = toStage.id;
    loopPath.dataset.kind = spec.kind;

    const activeDesc = backendActive && curTask?.activeCorrection ? activeLoopDescription(curTask.activeCorrection) : '';
    const loopTitle = document.createElementNS('http://www.w3.org/2000/svg', 'title');
    loopTitle.textContent = backendActive && activeDesc
      ? `${activeDesc} (${fromStage.id} → ${toStage.id})`
      : isLoopActive
        ? `Loop de ${spec.kind === 'replan' ? 'replanificación' : 'corrección'} activo (${fromStage.id} → ${toStage.id})${rounds ? ` · ${rounds} ronda(s)` : ''}`
        : `Loop de ${spec.kind === 'replan' ? 'replanificación' : 'corrección'} en caso de hallazgos (${fromStage.id} → ${toStage.id}): ${spec.label}`;
    loopPath.append(loopTitle);
    svg.append(loopPath);
  });

  // 3. Render nodes with Status Icon (left), Label (middle), Model Badge (right), and Toggle Switch (far right)
  nodes.forEach((node) => {
    const stage = node.stage;
    const view = getWorkflowStageView(stage);
    const selectedProfile = S.state.config.profiles[stage.profile];
    const currentModel = configModelForRole(stage.role, selectedProfile) || selectedProfile?.model || 'Auto';

    const card = element('div', `flow-node-card${!stage.enabled ? ' disabled' : ''}${view.status === 'running' ? ' running' : ''}${roomy ? ' flow-tall' : ''}`);
    card.style.left = `${Math.round(node.x - node.width / 2)}px`;
    card.style.top = `${Math.round(node.y - node.height / 2)}px`;
    card.style.width = `${node.width}px`;
    card.style.height = `${node.height}px`;
    card.dataset.stage = stage.id;
    card.setAttribute('draggable', 'true');

    // 1. Drag Handle
    const dragHandle = element('span', 'flow-card-drag-handle', '⋮⋮');
    dragHandle.title = 'Arrastra para reordenar etapa en el flujo';

    // 2. Status Icon (a la izquierda, junto al drag handle)
    const statusIcon = renderStageStatusIcon(view, stage);

    // 3. Single readable title
    const labelEl = element('span', 'flow-card-label', stageDisplayName(stage));
    labelEl.title = `${stageDisplayName(stage)} (${stage.id})`;

    // 4. Draggable Model Badge (permite arrastrar el modelo a otra tarjeta)
    const modelBadge = modelBadgeElement(selectedProfile, currentModel);
    modelBadge.title = `Modelo: ${currentModel} (Arrastra a otra tarjeta para asignárselo)`;
    modelBadge.setAttribute('draggable', 'true');

    modelBadge.addEventListener('dragstart', (e) => {
      e.stopPropagation();
      e.dataTransfer.setData('application/swe-model', currentModel);
      e.dataTransfer.setData('application/swe-source-stage', stage.id);
      e.dataTransfer.setData('text/plain', currentModel);
      e.dataTransfer.effectAllowed = 'copyMove';
      modelBadge.classList.add('model-badge-dragging');
    });

    modelBadge.addEventListener('dragend', () => {
      modelBadge.classList.remove('model-badge-dragging');
      for (const c of nodesRoot.querySelectorAll('.flow-node-card')) {
        c.classList.remove('model-drop-target');
      }
    });

    // 5. Toggle Switch (fila inferior, a la derecha)
    const toggle = element('input', 'agent-toggle tiny-toggle');
    toggle.type = 'checkbox';
    toggle.checked = stage.enabled;
    toggle.dataset.action = 'toggle-stage';
    toggle.dataset.stage = stage.id;
    toggle.title = `${stage.enabled ? 'Pausar' : 'Activar'} ${stageDisplayName(stage)}`;
    toggle.setAttribute('aria-label', `${stage.enabled ? 'Pausar' : 'Activar'} etapa ${stage.id}`);

    // Cuerpo de la tarjeta (columna con header y footer)
    const body = element('div', 'flow-card-body');

    // Fila superior (Header): [Title + Loop Badge] a la izquierda, [Model Badge] a la derecha
    const header = element('div', 'flow-card-header');
    const headerLeft = element('div', 'flow-card-header-left');
    headerLeft.append(labelEl);

    const stageLoop = view.loop || { rounds: 0, active: null, isFixer: false, isReview: false };
    if (stageLoop.rounds > 0 || stageLoop.active) {
      const loopBadge = element('span', `loop-badge flow-card-loop${stageLoop.active ? ' loop-active' : ''}`,
        stageLoop.active && curTask?.activeCorrection
          ? `↺ ${curTask.activeCorrection.round}/${curTask.activeCorrection.max}`
          : `↺ ${stageLoop.rounds}`);
      loopBadge.title = stageLoop.active && curTask?.activeCorrection
        ? activeLoopDescription(curTask.activeCorrection)
        : `Loop acumulado en ${stage.id}: ${stageLoop.rounds} ronda(s)`;
      headerLeft.append(loopBadge);
      if (stageLoop.active) card.classList.add('loop-involved');
    }

    header.append(headerLeft, modelBadge);

    // Fila inferior (Footer): [Spacer] a la izquierda, [Gate Buttons] perfectamente centrados, [Toggle Switch] a la derecha
    const footer = element('div', 'flow-card-footer');
    const footerSpacer = element('span', 'flow-card-footer-spacer');
    const gatesGrid = renderFlowCardGates(stage);
    footer.append(footerSpacer, gatesGrid, toggle);

    body.append(header, footer);

    // Estado del flujo centrado verticalmente a la izquierda + Cuerpo + Botón de reordenar centrado a la derecha
    card.append(statusIcon, body, dragHandle);

    // Hover effect to highlight connected edges & loops
    card.addEventListener('mouseenter', () => {
      for (const p of svg.querySelectorAll('.flow-edge-path, .flow-loop-path')) {
        if (p.dataset.source === stage.id || p.dataset.target === stage.id) {
          p.classList.add('active');
        }
      }
    });
    card.addEventListener('mouseleave', () => {
      for (const p of svg.querySelectorAll('.flow-edge-path.active, .flow-loop-path.active')) {
        if (!p.classList.contains('loop-active-always')) p.classList.remove('active');
      }
    });

    // Clicking card opens detailed stage in list view
    card.addEventListener('click', (e) => {
      if (e.target.closest('.flow-card-drag-handle, .agent-toggle, .flow-card-model-badge, .flow-gate-btn, .flow-card-gates')) return;
      S.flowViewMode = 'list';
      S.expandedStageSettings.add(stage.id);
      S.expandedStageOptions.add(stage.id);
      renderFlowView();
      const row = document.querySelector(`.role-assignment-row [data-stage="${stage.id}"]`)?.closest('.role-assignment-row');
      if (row) row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });

    // Drag and Drop (Stages & Models)
    card.addEventListener('dragstart', (e) => {
      if (e.target.closest('.flow-card-model-badge, .flow-gate-btn, .agent-toggle')) return;
      e.dataTransfer.setData('application/swe-stage', stage.id);
      e.dataTransfer.setData('text/plain', stage.id);
      e.dataTransfer.effectAllowed = 'move';
      card.classList.add('dragging');
    });

    card.addEventListener('dragend', () => {
      card.classList.remove('dragging');
      for (const c of nodesRoot.querySelectorAll('.flow-node-card')) {
        c.classList.remove('drop-target', 'model-drop-target');
      }
    });

    card.addEventListener('dragover', (e) => {
      e.preventDefault();
      const types = e.dataTransfer.types;
      if (types.includes('application/swe-model') || types.includes('application/swe-profile')) {
        card.classList.add('model-drop-target');
        e.dataTransfer.dropEffect = 'copy';
      } else {
        card.classList.add('drop-target');
        e.dataTransfer.dropEffect = 'move';
      }
    });

    card.addEventListener('dragleave', (e) => {
      if (!card.contains(e.relatedTarget)) {
        card.classList.remove('drop-target', 'model-drop-target');
      }
    });

    card.addEventListener('drop', async (e) => {
      e.preventDefault();
      card.classList.remove('drop-target', 'model-drop-target');

      // 1. Model / Profile dropped onto stage
      const droppedModel = e.dataTransfer.getData('application/swe-model');
      const droppedProfile = e.dataTransfer.getData('application/swe-profile');
      if (droppedModel) {
        try {
          const modelToSet = (droppedModel === 'Auto' || droppedModel === '—') ? null : droppedModel;
          await post('/api/config/role/model', { role: stage.role, model: modelToSet });
          showNotice(`Modelo ${droppedModel} asignado a la etapa ${stageDisplayName(stage)}.`);
          if (typeof refreshState === 'function') await refreshState();
          else if (S.state.config.roleModels) S.state.config.roleModels[stage.role] = modelToSet;
          renderFlowView();
        } catch (err) {
          showNotice(`Error al asignar modelo: ${err.message}`, true);
        }
        return;
      }
      if (droppedProfile) {
        try {
          await post('/api/config/role', { role: stage.role, profile: droppedProfile });
          showNotice(`Perfil ${droppedProfile} asignado a ${stageDisplayName(stage)}.`);
          if (typeof refreshState === 'function') await refreshState();
          renderFlowView();
        } catch (err) {
          showNotice(`Error al asignar perfil: ${err.message}`, true);
        }
        return;
      }

      // 2. Stage reordered onto stage
      const sourceStageId = e.dataTransfer.getData('application/swe-stage') || e.dataTransfer.getData('text/plain');
      if (sourceStageId && sourceStageId !== stage.id) {
        const pipelineList = S.state.config.pipeline;
        const oldIdx = pipelineList.findIndex((s) => s.id === sourceStageId);
        const targetIdx = pipelineList.findIndex((s) => s.id === stage.id);
        if (oldIdx !== -1 && targetIdx !== -1) {
          const newPipeline = [...pipelineList];
          const [moved] = newPipeline.splice(oldIdx, 1);
          newPipeline.splice(targetIdx, 0, moved);
          const newOrder = newPipeline.map((s) => s.id);
          try {
            const updatedConfig = await post('/api/config/pipeline/reorder', { stageIds: newOrder });
            S.state.config = updatedConfig;
            showNotice(`Flujo reordenado: ${stageDisplayName(moved)} movido.`);
            renderFlowView();
          } catch (err) {
            showNotice(`Error al reordenar: ${err.message}`, true);
          }
        }
      }
    });

    nodesRoot.append(card);
  });
}
