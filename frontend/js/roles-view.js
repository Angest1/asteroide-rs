/** Roles and profiles panel (SRP: role assignment UI only). */
import { S } from './state.js';
import { post } from './api.js';
import { agentLabel, configEffortForRole, configModelForRole, effortFreeFormFor, effortOptionsFor, renderEffortControl, renderModelSelect } from './composer.js';
import { refresh } from './tasks-view.js';
import { showNotice } from './ui.js';
import { confirmDialog } from './confirm.js';
import { getWorkflowStageView, renderFlowView, renderWorkflowStageSettings } from './workflow.js';
import { $, button, element } from './dom.js';
import { activeLoopDescription, displayStatus, loopBadgeText, loopKindName, roleName, statusClass } from './format.js';
import { selectElement } from './select.js';

/** Display order of the role cards. The role list itself is validated by the server (RoleSchema). */
const ALL_ROLES = ['planner', 'critic', 'reconciler', 'auditor', 'implementer', 'unit_tests', 'debugger', 'reviewer', 'security'];

export function renderRoleAssignments() {
  const root = $('#role-assignments'); root.replaceChildren();
  const roles = Object.keys(S.state.config.roleProfiles);
  const firstStageIndex = (role) => S.state.config.pipeline.findIndex((stage) => stage.role === role);
  roles.sort((left, right) => {
    const leftIndex = firstStageIndex(left); const rightIndex = firstStageIndex(right);
    if (leftIndex < 0 && rightIndex < 0) return 0;
    if (leftIndex < 0) return 1;
    if (rightIndex < 0) return -1;
    return leftIndex - rightIndex;
  });
  const activeCount = S.state.config.pipeline.filter((stage) => stage.enabled && S.state.config.profiles[stage.profile] && S.state.config.agents[S.state.config.profiles[stage.profile]?.agent]?.enabled).length;
  $('#pipeline-state').textContent = `${activeCount}/${S.state.config.pipeline.length}`;
  const routingToggle = $('#routing-auto');
  if (routingToggle) routingToggle.checked = S.state.config.routing?.auto === true;

  for (const role of roles) {
    const selectedId = S.state.config.roleProfiles[role];
    const selectedProfile = S.state.profiles.find((profile) => profile.id === selectedId);
    if (!selectedProfile) continue;
    const roleStages = S.state.config.pipeline.map((stage, index) => ({ stage, index })).filter(({ stage }) => stage.role === role);
    const byAgent = new Map();
    for (const profile of S.state.profiles) {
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
      const loop = view.loop || { rounds: 0, active: null, isFixer: false, isReview: false };
      if (loop.rounds > 0 || loop.active) {
        const badge = element('span', `loop-badge${loop.active ? ' loop-active' : ''}${loop.isFixer ? ' loop-fixer' : ''}${loop.isReview ? ' loop-review' : ''}`, `${loopBadgeText(loop.rounds)}${loop.active ? ' ●' : ''}`);
        const kind = loop.active ? loopKindName(loop.active.kind) : 'LOOP';
        badge.title = loop.active
          ? `${activeLoopDescription(loop.active)} — historia: ${loop.rounds} ronda(s)`
          : `Loop de ${stage.role === 'planner' || stage.role === 'implementer' ? 'reparación' : 'revisión'}: ${loop.rounds} ronda(s) acumuladas`;
        badge.setAttribute('aria-label', badge.title);
        stageControl.append(badge);
      }
      const toggle = element('input', 'agent-toggle tiny-toggle'); toggle.type = 'checkbox'; toggle.checked = stage.enabled;
      toggle.dataset.action = 'toggle-stage'; toggle.dataset.stage = stage.id;
      toggle.setAttribute('aria-label', `${toggle.checked ? 'Desactivar' : 'Activar'} solo la etapa ${stage.id}`);
      toggle.title = `Pausar o activar ${stage.id}`;
      stageControl.append(toggle); mainStageControls.append(stageControl);
    }
    heading.append(headingCopy, mainStageControls);
    const task = S.selectedTask && (S.selectedTask.mode ?? 'pipeline') === 'pipeline' ? S.selectedTask : null;
    const active = task?.activeCorrection || null;
    let loopBanner = null;
    if (active) {
      const involves = roleStages.some(({ stage }) => stage.id === active.reviewStageId || stage.id === active.fixerStageId);
      if (involves) {
        loopBanner = element('div', `loop-banner loop-${active.kind}${task.status === 'running' ? ' loop-running' : ''}`,
          active.kind === 'replan'
            ? `↺ Replanificación ${active.round}/${active.max}: ${active.fixerStageId} → ${active.reviewStageId} · ${active.findingsCount} hallazgo(s)`
            : `↺ Corrección ${active.round}/${active.max}: ${active.fixerStageId} → ${active.reviewStageId} · ${active.findingsCount} hallazgo(s)`);
        loopBanner.title = activeLoopDescription(active);
      }
    }
    const settings = element('div', 'role-settings');
    const select = selectElement('role-select role-assignment-select');
    select.dataset.action = 'set-role-profile'; select.dataset.role = role;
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
    if (loopBanner) row.append(heading, loopBanner, settings, stageList);
    else row.append(heading, settings, stageList);
    root.append(row);
  }
}

/** Stage chips reflect the open conversation only when it is a pipeline run; otherwise they describe the configuration. */

export function renderRolesView() {
  const root = $('#roles-list');
  if (!root || !S.state?.config) return;
  root.replaceChildren();

  for (const role of ALL_ROLES) {
    const selectedProfileId = S.state.config.roleProfiles?.[role];
    const selectedProfile = S.state.config.profiles?.[selectedProfileId];
    const roleConfig = S.state.config.roleConfigs?.[role] || { generateArtifact: true, emitsVerdict: false };
    const activePrompt = roleConfig.prompt?.trim() || '';
    const roleStages = S.state.config.pipeline?.filter((s) => s.role === role) || [];
    const activeStages = roleStages.filter((s) => s.enabled);

    const card = element('div', 'profile-card role-card');

    // Header
    const header = element('div', 'profile-card-header');
    const titleGroup = element('div', 'profile-card-title-group');
    const roleTag = element('span', 'profile-agent-pill', roleName(role));
    titleGroup.append(roleTag);

    if (roleStages.length) {
      const inUseTag = element('span', 'badge-hint', `${activeStages.length}/${roleStages.length} etapas`);
      inUseTag.title = `Etapas en flujo: ${roleStages.map((s) => s.id).join(', ')}`;
      titleGroup.append(inUseTag);
    }

    const actions = element('div', 'profile-card-actions');
    const editBtn = button('Configurar Rol', 'edit-role-btn', 'small-button', { action: 'edit-role', role });
    editBtn.title = `Configurar prompt, artefactos, veredictos y modelo para ${roleName(role)}`;
    actions.append(editBtn);
    header.append(titleGroup, actions);

    // Body
    const body = element('div', 'profile-card-body');
    const metaRow = element('div', 'profile-meta-row');

    const harnessName = selectedProfile ? agentLabel(selectedProfile) : 'Sin harness';
    metaRow.append(element('span', 'muted', `Harness: ${harnessName}`));

    const modelName = configModelForRole(role, selectedProfile) || selectedProfile?.model || 'Auto';
    const modelTag = element('span', 'profile-model-tag', `Modelo: ${modelName}`);
    if (modelName && modelName !== 'Auto') {
      modelTag.setAttribute('draggable', 'true');
      modelTag.style.cursor = 'grab';
      modelTag.title = 'Arrastra este modelo a cualquier tarjeta del diagrama para asignarlo';
      modelTag.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData('application/swe-model', modelName);
        e.dataTransfer.effectAllowed = 'copy';
      });
    }
    metaRow.append(modelTag);

    const effortName = configEffortForRole(role, selectedProfile);
    if (effortName) {
      metaRow.append(element('span', 'muted', `· Esfuerzo: ${effortName}`));
    }

    const artifactStatus = roleConfig.generateArtifact !== false;
    metaRow.append(element('span', `status-tag ${artifactStatus ? 'ready' : 'off'}`, artifactStatus ? 'Genera Artefactos' : 'Sin Artefactos'));

    const verdictStatus = roleConfig.emitsVerdict || ['reviewer', 'security', 'auditor'].includes(role);
    if (verdictStatus) {
      metaRow.append(element('span', 'status-tag ready', 'Emite Veredicto'));
    }

    body.append(metaRow);

    // Prompt preview
    if (activePrompt) {
      const promptBox = element('div', 'profile-prompt-snippet', activePrompt);
      promptBox.title = 'Prompt operativo del rol (editable)';
      body.append(promptBox);
    }

    card.append(header, body);
    root.append(card);
  }
}

export function populateRoleModelDropdown(agent, currentModel, provider) {
  const container = $('#role-model-dropdown');
  const trigger = $('#role-model-search-trigger');
  const label = $('#role-model-selected-label');
  const menu = $('#role-model-menu');
  const filterInput = $('#role-model-filter');
  const optionsRoot = $('#role-model-options');
  const hiddenInput = $('#role-model-input');
  if (!container || !trigger || !label || !menu || !filterInput || !optionsRoot || !hiddenInput) return;

  hiddenInput.value = currentModel || '';
  filterInput.value = '';

  const catalog = S.modelCatalogs?.[agent]?.models || [];
  const scoped = provider ? catalog.filter((m) => m.id.toLowerCase().startsWith(`${provider.toLowerCase()}/`)) : [];
  const models = scoped.length ? scoped : catalog;

  const currentDisplay = currentModel
    ? (models.find((m) => m.id === currentModel)?.name || currentModel)
    : 'Auto';
  label.textContent = currentDisplay;

  function renderOptions(query = '') {
    optionsRoot.replaceChildren();
    const q = query.trim().toLowerCase();

    // Option 1: Automatic
    if (!q || 'auto'.includes(q)) {
      const autoBtn = element('button', `dropdown-search-option${!hiddenInput.value ? ' selected' : ''}`);
      autoBtn.type = 'button';
      autoBtn.innerHTML = `<span>Auto</span><span class="dropdown-search-option-meta">Default</span>`;
      autoBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        hiddenInput.value = '';
        label.textContent = 'Auto';
        closeMenu();
        populateRoleEffortControl(agent, '', $('#role-effort-select')?.value || '');
      });
      optionsRoot.append(autoBtn);
    }

    let exactMatch = false;
    for (const model of models) {
      const name = model.name && model.name !== model.id ? model.name : '';
      const text = `${name} ${model.id}`.toLowerCase();
      if (q && !text.includes(q)) continue;
      if (model.id.toLowerCase() === q) exactMatch = true;

      const isSelected = hiddenInput.value === model.id;
      const optBtn = element('button', `dropdown-search-option${isSelected ? ' selected' : ''}`);
      optBtn.type = 'button';
      const labelText = name ? `${name}` : model.id;
      optBtn.innerHTML = `<span>${labelText}</span><span class="dropdown-search-option-meta">${model.id}</span>`;
      optBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        hiddenInput.value = model.id;
        label.textContent = name || model.id;
        closeMenu();
        populateRoleEffortControl(agent, model.id, $('#role-effort-select')?.value || '');
      });
      optionsRoot.append(optBtn);
    }

    // Custom model option if typed and no exact match
    if (q && !exactMatch) {
      const customBtn = element('button', 'dropdown-search-option');
      customBtn.type = 'button';
      customBtn.innerHTML = `<span>Usar «${query.trim()}»</span><span class="dropdown-search-custom-badge">Personalizado</span>`;
      customBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        hiddenInput.value = query.trim();
        label.textContent = query.trim();
        closeMenu();
        populateRoleEffortControl(agent, query.trim(), $('#role-effort-select')?.value || '');
      });
      optionsRoot.append(customBtn);
    }
  }

  function openMenu() {
    menu.classList.remove('hidden');
    container.classList.add('open');
    trigger.setAttribute('aria-expanded', 'true');
    renderOptions(filterInput.value);
    filterInput.focus();
  }

  function closeMenu() {
    menu.classList.add('hidden');
    container.classList.remove('open');
    trigger.setAttribute('aria-expanded', 'false');
  }

  trigger.onclick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (menu.classList.contains('hidden')) openMenu();
    else closeMenu();
  };

  filterInput.oninput = () => {
    renderOptions(filterInput.value);
  };
  filterInput.onclick = (e) => e.stopPropagation();

  document.addEventListener('pointerdown', (e) => {
    if (!container.contains(e.target)) closeMenu();
  }, { capture: true });
}

export function populateRoleEffortControl(agent, currentModel, currentEffort) {
  const effortSelect = $('#role-effort-select');
  const effortInput = $('#role-effort-input');
  if (!effortSelect || !effortInput) return;

  if (effortFreeFormFor(agent)) {
    effortSelect.classList.add('hidden');
    effortInput.classList.remove('hidden');
    effortInput.value = currentEffort || '';
  } else {
    effortInput.classList.add('hidden');
    effortSelect.classList.remove('hidden');
    effortSelect.replaceChildren();

    const options = effortOptionsFor(agent, currentModel);
    const automatic = element('option', '', 'Auto');
    automatic.value = '';
    effortSelect.append(automatic);

    const available = new Set();
    for (const effort of options) {
      if (available.has(effort.id)) continue;
      available.add(effort.id);
      const opt = element('option', '', effort.id);
      opt.value = effort.id;
      if (effort.description) opt.title = effort.description;
      effortSelect.append(opt);
    }
    if (currentEffort && !available.has(currentEffort)) {
      const cur = element('option', '', currentEffort);
      cur.value = currentEffort;
      effortSelect.append(cur);
    }
    effortSelect.value = currentEffort || '';
  }
}

export function openRoleDialog(role) {
  const dialog = $('#role-dialog');
  const errorEl = $('#role-dialog-error');
  if (!dialog || !S.state?.config) return;

  if (errorEl) {
    errorEl.classList.add('hidden');
    errorEl.textContent = '';
  }

  $('#role-id-input').value = role;
  $('#role-dialog-eyebrow').textContent = 'CONFIGURACIÓN DE ROL';
  $('#role-dialog-title').textContent = `Configurar: ${roleName(role)} (${role})`;

  // Populate profiles select (<swe-select>)
  const profileSelect = $('#role-profile-select');
  profileSelect.replaceChildren();
  const currentProfileId = S.state.config.roleProfiles?.[role] || '';

  for (const profile of S.state.profiles || []) {
    const opt = element('option', '', agentLabel(profile));
    opt.value = profile.id;
    if (profile.id === currentProfileId) opt.selected = true;
    profileSelect.append(opt);
  }
  profileSelect.value = currentProfileId;

  // Selected profile details
  const activeProfile = S.state.config.profiles?.[currentProfileId];
  const activeAgent = activeProfile?.agent || 'gemini';
  const activeProvider = activeProfile?.provider;

  // Model & effort current values
  const currentModel = S.state.config.roleModels?.[role] || '';
  const currentEffort = S.state.config.roleEfforts?.[role] || '';

  // Setup Model Dropdown Search & Effort Control
  populateRoleModelDropdown(activeAgent, currentModel, activeProvider);
  populateRoleEffortControl(activeAgent, currentModel, currentEffort);

  // Profile change listener in dialog
  profileSelect.onchange = () => {
    const newProfileId = profileSelect.value;
    const newProfile = S.state.config.profiles?.[newProfileId];
    const newAgent = newProfile?.agent || 'gemini';
    const newProvider = newProfile?.provider;
    populateRoleModelDropdown(newAgent, $('#role-model-input')?.value || '', newProvider);
    populateRoleEffortControl(newAgent, $('#role-model-input')?.value || '', $('#role-effort-select')?.value || '');
  };

  // Role config
  const roleConfig = S.state.config.roleConfigs?.[role] || { generateArtifact: true, emitsVerdict: false };
  $('#role-artifact-path-input').value = roleConfig.artifactPath || '';
  $('#role-generate-artifact-checkbox').checked = roleConfig.generateArtifact !== false;
  $('#role-emits-verdict-checkbox').checked = !!(roleConfig.emitsVerdict || ['reviewer', 'security', 'auditor'].includes(role));

  // Prepopulate prompt with full base prompt if not set
  // The effective prompt comes from the server (config/role-prompts.json): the custom text, or the shipped default.
  $('#role-prompt-textarea').value = roleConfig.prompt || '';
  $('#reset-role-prompt').classList.toggle('hidden', !roleConfig.promptCustomized);

  dialog.showModal();
}

export async function handleRoleFormSubmit(e) {
  e.preventDefault();
  const errorEl = $('#role-dialog-error');
  const submitBtn = $('#submit-role-dialog');
  if (errorEl) {
    errorEl.classList.add('hidden');
    errorEl.textContent = '';
  }
  if (submitBtn) submitBtn.disabled = true;

  const role = $('#role-id-input').value;
  const profileId = $('#role-profile-select').value;
  const model = $('#role-model-input').value.trim() || null;
  const effort = ($('#role-effort-input').classList.contains('hidden') ? $('#role-effort-select').value : $('#role-effort-input').value).trim() || null;
  const artifactPath = $('#role-artifact-path-input').value.trim() || undefined;
  const generateArtifact = $('#role-generate-artifact-checkbox').checked;
  const emitsVerdict = $('#role-emits-verdict-checkbox').checked;
  // Blank means the shipped default; the server stores nothing when the text equals the default.
  const prompt = $('#role-prompt-textarea').value.trim() || null;

  try {
    if (profileId && profileId !== S.state.config.roleProfiles?.[role]) {
      S.state.config = await post('/api/config/role', { role, profileId });
    }
    S.state.config = await post('/api/config/role/model', { role, model });
    S.state.config = await post('/api/config/role/effort', { role, effort });
    S.state.config = await post('/api/config/role/settings', {
      role,
      settings: { generateArtifact, emitsVerdict, artifactPath, prompt },
    });

    $('#role-dialog').close();
    showNotice(`Configuración del rol «${roleName(role)}» guardada.`);
    await refresh();
    renderRolesView();
    renderFlowView();
  } catch (err) {
    if (errorEl) {
      errorEl.textContent = err.message || 'Error al guardar el rol.';
      errorEl.classList.remove('hidden');
    } else {
      showNotice(err.message, true);
    }
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

/* ---------- sidebar: conversations ---------- */

/** Restores the shipped default prompt of the role being edited (the server clears the custom text). */
export async function resetRolePrompt() {
  const role = $('#role-id-input').value;
  const button = $('#reset-role-prompt');
  const ok = await confirmDialog({
    eyebrow: 'PROMPT DE ROL', title: '¿Restablecer el prompt?', message: `«${roleName(role)}» volverá al prompt por defecto.`,
    detail: 'Se perderá el texto personalizado actual.', confirmText: 'Restablecer', cancelText: 'Cancelar', variant: 'warning', iconName: 'alert',
  });
  if (!ok) return;
  button.disabled = true;
  try {
    S.state.config = await post('/api/config/role/settings', { role, settings: { prompt: null } });
    $('#role-prompt-textarea').value = S.state.config.roleConfigs?.[role]?.prompt || '';
    button.classList.add('hidden');
    showNotice(`Prompt de «${roleName(role)}» restablecido al valor por defecto.`);
    renderRolesView();
  } catch (err) {
    showNotice(err.message, true);
  } finally {
    button.disabled = false;
  }
}
