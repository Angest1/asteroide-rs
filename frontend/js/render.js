/** Render coordinator (SRP: change-gated re-render dispatch only). */
import { S } from './state.js';
import { positionChatRail } from './chat-view.js';
import { currentWorkspace, effortOptionsFor, renderComposer, runnableAgents, taskActive } from './composer.js';
import { visibleTasks } from './history-view.js';
import { effectiveUsage, renderMessages } from './messages-view.js';
import { refresh, render, renderApprovals, renderHeader, renderRunBanner, renderStageTracker } from './tasks-view.js';
import { renderFlowView } from './workflow.js';
import { $, button } from './dom.js';

export function gated(name, signature, render) {
  if (S.renderSigs.get(name) === signature) return;
  S.renderSigs.set(name, signature);
  render();
}

/** Cheap signatures so a background task update only rebuilds the sidebar/drawer regions whose data actually changed. */

export function agentsSignature() {
  return (S.state?.agents || []).map((agent) => `${agent.id}:${agent.enabled ? 1 : 0}:${agent.installed ? 1 : 0}:${agent.runnable ? 1 : 0}:${agent.state}`).join(',');
}

export function rolesSignature() {
  const config = S.state?.config;
  if (!config) return 'none';
  const profiles = (S.state.profiles || []).map((profile) => `${profile.id}:${profile.agent}:${profile.provider ?? ''}:${profile.model ?? ''}:${profile.effort ?? ''}:${profile.enabled ? 1 : 0}:${(profile.roles || []).join('+')}`).join(',');
  const roleProfiles = Object.entries(config.roleProfiles).map(([role, id]) => `${role}=${id}`).join(',');
  const roleModels = Object.entries(config.roleModels || {}).map(([role, model]) => `${role}=${model}`).join(',');
  const roleEfforts = Object.entries(config.roleEfforts || {}).map(([role, value]) => `${role}=${value}`).join(',');
  // The no-chat gate buttons edit the new-chat defaults, so their changes must also rebuild the view.
  const newChatGate = `${config.newChatDefaults?.gate?.human ?? ''}:${config.newChatDefaults?.gate?.consensus ?? ''}`;
  const newChatRoleGates = Object.entries(config.newChatDefaults?.roleGates || {}).map(([role, gate]) => `${role}=${gate?.human ?? ''}:${gate?.consensus ?? ''}`).join(',');
  const pipeline = config.pipeline.map((stage) => `${stage.id}:${stage.role}:${stage.profile}:${stage.enabled ? 1 : 0}:${(stage.dependsOn || []).join('+')}:${stage.parallelSafe ? 1 : 0}:${stage.gate?.human ?? ''}:${stage.gate?.consensus ?? ''}:${stage.gate?.review ?? ''}`).join(',');
  const agents = (S.state.agents || []).map((agent) => `${agent.id}:${agent.enabled ? 1 : 0}:${agent.runnable ? 1 : 0}`).join(',');
  const statuses = S.selectedTask ? S.selectedTask.results.map((result) => `${result.stageId}:${result.status}`).join(',') : '';
  // The diagram buttons display the selected chat's gates, so their changes must also rebuild the view.
  const taskGates = S.selectedTask ? (S.selectedTask.pipeline || []).map((stage) => `${stage.id}:${stage.gate?.human ?? ''}:${stage.gate?.consensus ?? ''}:${stage.gate?.review ?? ''}`).join(',') : '';
  return [S.flowViewMode, profiles, roleProfiles, roleModels, roleEfforts, newChatGate, newChatRoleGates, pipeline, agents, statuses, taskGates, S.selectedTask?.id ?? ''].join('|');
}

export function historySignature() {
  const tasks = visibleTasks().map((task) => `${task.id}:${task.status}:${task.updatedAt}:${task.archived ? 1 : 0}:${task.currentStage ?? ''}:${task.title || task.prompt || ''}`).join('|');
  return [tasks, S.statusFilter, S.searchTerm, $('#show-archived').checked ? 1 : 0, S.selectedTaskId].join('#');
}

export function eventsSignature() {
  if (!S.selectedTask) return 'none';
  const results = S.selectedTask.results.map((result) => `${result.stageId}:${result.status}:${result.durationMs ?? ''}:${result.error ?? ''}`).join(',');
  const artifacts = (S.selectedTask.mode ?? 'pipeline') !== 'pipeline' ? [] : (S.selectedTask.artifacts || []);
  return `${results}|${artifacts.join(',')}`;
}

export function artifactsSignature() {
  if (!S.selectedTask) return 'none';
  const artifacts = (S.selectedTask.mode ?? 'pipeline') !== 'pipeline' ? [] : (S.selectedTask.artifacts || []);
  return `${S.selectedTask.id}|${['queued', 'running'].includes(S.selectedTask.status) ? 'working' : 'idle'}|${artifacts.join(',')}`;
}

export function metricsSignature() {
  if (!S.selectedTask) return 'none';
  const usageKeys = S.selectedTask.messages.map((m) => {
    const u = effectiveUsage(m);
    if (!u) return `none:${m.tools?.length ?? 0}`;
    return [
      u.totalTokens ?? 0, u.inputTokens ?? 0, u.outputTokens ?? 0, u.cacheReadTokens ?? 0, u.cacheWriteTokens ?? 0,
      u.reasoningTokens ?? 0, u.costUsd ?? 0, u.durationMs ?? 0, u.contextTokens ?? 0, u.contextWindow ?? 0,
      u.toolCalls ?? m.tools?.length ?? 0,
    ].join(':');
  }).join(',');
  return `${S.selectedTask.id}:${S.selectedTask.messages.length}:${usageKeys}`;
}
/** Force the drawer's role panel to rebuild now (after an explicit edit) and keep its signature in sync. */

export function renderRolesNow() {
  renderFlowView();
  S.renderSigs.set('roles', safeSignature(rolesSignature));
}

export function safely(name, fn) {
  try { fn(); } catch (error) { console.error(`Render failed in ${name}`, error); }
}

/** Compute a region signature; if the signature itself throws, use a fresh value so the region still renders. */

export function safeSignature(fn) {
  try { return fn(); } catch (error) { console.error('Region signature failed', error); return `!${Math.random()}`; }
}

export function renderLive() {
  const root = $('#messages');
  const task = S.selectedTask;
  const base = task ? [task.id, task.status, task.currentStage, task.error, task.stageIndex, task.title, task.mode].join('|') : 'none';
  const results = task ? task.results.map((result) => `${result.stageId}:${result.status}`).join(',') : '';
  const runnable = runnableAgents().map((agent) => agent.id).join(',');
  safely('header', () => gated('header', `${base}|${task ? task.messages.filter((message) => message.hidden).length : 0}|${S.showHidden}|${S.composerMode}|${S.composerAgent}|${currentWorkspace()}|${S.state?.activeRuns?.length ?? 0}`, renderHeader));
  safely('tracker', () => gated('tracker', `${base}|${results}`, renderStageTracker));
  safely('banner', () => gated('banner', `${base}|${results}|${S.state?.activeRuns?.length ?? 0}|${task?.lastRewindId ?? ''}`, renderRunBanner));
  safely('approvals', () => gated('approvals', task ? `${task.approvals.map((approval) => `${approval.id}:${approval.status}`).join(',')}|${task.pendingQuestion?.id ?? ''}|${task.id}` : '', renderApprovals));
  safely('messages', renderMessages);
  const activeAgent = (task?.agent ?? S.composerAgent) || '';
  const currentModel = $('#model-input')?.value?.trim() ?? (task ? (task.model ?? '') : (S.composerModels[activeAgent] ?? ''));
  const effortCount = effortOptionsFor(activeAgent, currentModel).length;
  safely('composer', () => gated('composer', `${base}|${S.composerMode}|${S.composerAgent}|${runnable}|${S.modelCatalogs ? 1 : 0}|${task?.model ?? ''}|${task?.effort ?? ''}|${currentModel}|${S.composerEfforts[activeAgent] ?? ''}|${S.modelCatalogs?.[activeAgent]?.supportsEffort ? 1 : 0}|${S.modelCatalogs?.[activeAgent]?.effortFreeForm ? 1 : 0}|${effortCount}`, renderComposer));
  if (S.stickToBottom) root.scrollTop = root.scrollHeight;
  updateScrollButton();
}

export function updateScrollButton() {
  const root = $('#messages');
  const button = $('#scroll-bottom');
  button.classList.toggle('hidden', root.scrollHeight - root.scrollTop - root.clientHeight < 160);
  // Float the button just above the composer (including any approval card) so they never overlap.
  const zone = document.querySelector('.composer-zone');
  if (zone) button.style.bottom = `${Math.round(zone.getBoundingClientRect().height + 14)}px`;
  positionChatRail();
}

/* ---------- composer ---------- */

export function schedulePoll() {
  clearTimeout(S.pollTimer);
  const busy = taskActive(S.selectedTask) || S.state?.tasks?.some((task) => S.ACTIVE_STATUSES.includes(task.status));
  const delay = S.connected ? (busy ? 5000 : 15000) : (busy ? 700 : 2500);
  S.pollTimer = setTimeout(async () => {
    if (!document.hidden && !document.querySelector('dialog[open]')) {
      const active = document.activeElement;
      const isEditingControl = active instanceof HTMLElement && (active.matches('select') || active.matches('.rename-input') || (active.matches('input') && active.closest('.drawer')) || !!active.closest('.swe-select'));
      if (!isEditingControl) await refresh({ quiet: true });
    }
    schedulePoll();
  }, delay);
}

/* ---------- pwa and service worker (see ./js/pwa.js) ---------- */
