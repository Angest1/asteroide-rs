/** App menus and dialogs (SRP: menus, workspace picker and rewind prompts only). */
import { S } from './state.js';
import { post } from './api.js';
import { pickNativeFolder } from './runtime-bridge.js';
import { currentWorkspace } from './composer.js';
import { activateWorkspace } from './tasks-view.js';
import { showNotice } from './ui.js';
import { $, element, icon } from './dom.js';
import { workspaceLabel } from './format.js';
import { t } from './i18n.js';

let activeAppMenuTrigger = null;

export function clearDrafts() {
  let removed = 0;
  try {
    for (const key of Object.keys(localStorage)) if (key.startsWith('swe-draft:')) { localStorage.removeItem(key); removed += 1; }
  } catch { /* storage unavailable */ }
  return removed;
}

export function clearAllLocalData() {
  try {
    for (const key of Object.keys(localStorage)) if (key.startsWith('swe-')) localStorage.removeItem(key);
    for (const key of Object.keys(sessionStorage)) if (key.startsWith('swe-')) sessionStorage.removeItem(key);
  } catch { /* storage unavailable */ }
}

export function buildAppMenu() {
  const visibleItems = S.APP_MENU_ITEMS.filter((item) => !(typeof item.hidden === 'function' ? item.hidden() : item.hidden));
  S.appMenu.replaceChildren(...visibleItems.map((item) => {
    if (item.separator) return element('div', 'app-menu-separator');
    if (item.heading) {
      const headingText = typeof item.heading === 'function' ? item.heading() : item.heading;
      return element('div', 'app-menu-heading', headingText);
    }
    const isChecked = typeof item.checked === 'function' ? item.checked() : false;
    const isSelected = Boolean(item.radio && isChecked);
    const entry = element('button', `app-menu-item${item.danger ? ' danger' : ''}${isSelected ? ' selected' : ''}`);
    entry.type = 'button';
    entry.setAttribute('role', item.radio ? 'menuitemradio' : item.checked && !item.stayOpen ? 'menuitemcheckbox' : 'menuitem');
    entry.dataset.menu = item.id;
    const titleText = typeof item.title === 'function' ? item.title() : item.title;
    if (titleText) entry.title = titleText;
    if (item.radio) entry.append(icon(isChecked ? 'check' : 'circle'));
    else if (item.icon) entry.append(icon(item.icon));
    const labelText = typeof item.label === 'function' ? item.label() : item.label;
    entry.append(element('span', 'app-menu-item-label', labelText));
    const hintText = typeof item.hint === 'function' ? item.hint() : item.hint;
    if (hintText) entry.append(element('span', 'app-menu-item-meta', hintText));
    if (item.radio) {
      entry.setAttribute('aria-checked', String(isChecked));
    } else if (item.checked && !item.stayOpen) {
      entry.setAttribute('aria-checked', String(isChecked));
      entry.append(element('span', 'app-menu-switch'));
    }
    return entry;
  }));
}

export function positionAppMenu() {
  const trigger = (activeAppMenuTrigger && activeAppMenuTrigger.isConnected && activeAppMenuTrigger.offsetParent)
    ? activeAppMenuTrigger
    : $('#app-menu-btn');
  if (!trigger) return;
  const rect = trigger.getBoundingClientRect();
  const width = S.appMenu.offsetWidth || 248;
  const height = S.appMenu.offsetHeight || 0;
  const below = rect.bottom + 6;
  const fitsBelow = below + height <= window.innerHeight - 8;
  const top = fitsBelow ? below : Math.max(8, rect.top - height - 6);
  const left = Math.min(Math.max(8, rect.right - width), Math.max(8, window.innerWidth - width - 8));
  S.appMenu.dataset.placement = fitsBelow ? 'bottom' : 'top';
  S.appMenu.style.top = `${Math.round(top)}px`;
  S.appMenu.style.left = `${Math.round(left)}px`;
}

export function openAppMenu(triggerEl) {
  if (triggerEl) activeAppMenuTrigger = triggerEl;
  buildAppMenu();
  for (const btn of document.querySelectorAll('[data-app-menu-trigger]')) {
    btn.setAttribute('aria-expanded', String(btn === (activeAppMenuTrigger || $('#app-menu-btn'))));
  }
  S.appMenu.classList.remove('hidden');
  positionAppMenu();
}

export function closeAppMenu() {
  for (const btn of document.querySelectorAll('[data-app-menu-trigger]')) {
    btn.setAttribute('aria-expanded', 'false');
  }
  S.appMenu.classList.add('hidden');
}

export function openWorkspaceDialog() {
  $('#workspace-input').value = S.state?.workspacePath || '';
  $('#workspace-error').textContent = '';
  $('#workspace-error').classList.add('hidden');
  $('#workspace-dialog').showModal();
}

export function detectedProjectPaths() {
  const seen = new Map();
  for (const task of S.state?.tasks || []) {
    const p = task.workspacePath;
    if (p) seen.set(String(p).toLowerCase(), p);
  }
  const current = currentWorkspace();
  if (current) seen.set(String(current).toLowerCase(), current);
  return [...seen.values()].sort((a, b) => workspaceLabel(a).localeCompare(workspaceLabel(b)) || a.localeCompare(b));
}

export function buildProjectMenu() {
  const current = String(currentWorkspace() || '').toLowerCase();
  S.projectMenu.replaceChildren();
  const projects = detectedProjectPaths();
  if (!projects.length) S.projectMenu.append(element('div', 'app-menu-empty', t('orchestrator.noDetectedProjects')));
  for (const path of projects) {
    const active = String(path).toLowerCase() === current;
    const item = element('button', `app-menu-item${active ? ' selected' : ''}`);
    item.type = 'button';
    item.setAttribute('role', 'menuitem');
    item.dataset.project = path;
    item.title = path;
    item.append(icon(active ? 'check' : 'folder'), element('span', 'app-menu-item-label', workspaceLabel(path)));
    if (active) item.append(element('span', 'app-menu-item-meta', t('orchestrator.activeTag')));
    S.projectMenu.append(item);
  }
  S.projectMenu.append(element('div', 'app-menu-separator'));
  const choose = element('button', 'app-menu-item');
  choose.type = 'button';
  choose.setAttribute('role', 'menuitem');
  choose.dataset.project = '__choose__';
  choose.append(icon('folder'), element('span', 'app-menu-item-label', t('orchestrator.chooseAnotherFolder')));
  S.projectMenu.append(choose);
}

export function positionProjectMenu() {
  const trigger = $('#open-workspace');
  if (!trigger) return;
  const rect = trigger.getBoundingClientRect();
  const width = S.projectMenu.offsetWidth || rect.width || 248;
  const height = S.projectMenu.offsetHeight || 0;
  const below = rect.bottom + 6;
  const fitsBelow = below + height <= window.innerHeight - 8;
  const top = fitsBelow ? below : Math.max(8, rect.top - height - 6);
  const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - width - 8));
  S.projectMenu.dataset.placement = fitsBelow ? 'bottom' : 'top';
  S.projectMenu.style.top = `${Math.round(top)}px`;
  S.projectMenu.style.left = `${Math.round(left)}px`;
  S.projectMenu.style.minWidth = `${Math.round(rect.width)}px`;
}

export function openProjectMenu() {
  buildProjectMenu();
  $('#open-workspace')?.setAttribute('aria-expanded', 'true');
  S.projectMenu.classList.remove('hidden');
  positionProjectMenu();
}

export function closeProjectMenu() {
  $('#open-workspace')?.setAttribute('aria-expanded', 'false');
  S.projectMenu.classList.add('hidden');
}

export async function chooseProject(path) {
  closeProjectMenu();
  if (!path || path === currentWorkspace()) return;
  try {
    const result = await post('/api/workspace/select', { workspacePath: path });
    await activateWorkspace(result.workspacePath);
  } catch (error) { showNotice(error.message, true); }
}

/** Open the native OS folder picker to switch the project. */

export async function pickWorkspaceFolder() {
  closeProjectMenu();
  if (S.picking) return;
  S.picking = true;
  try {
    const nativePicked = await pickNativeFolder(currentWorkspace());
    if (nativePicked !== undefined) {
      if (nativePicked) {
        const res = await post('/api/workspace/select', { workspacePath: nativePicked });
        await activateWorkspace(res.workspacePath);
      }
      return;
    }
    const result = await post('/api/workspace/pick');
    if (!result.cancelled) await activateWorkspace(result.workspacePath);
  } catch (error) {
    // The native picker can be unavailable (e.g. remote session): fall back to manual entry.
    openWorkspaceDialog();
    $('#workspace-error').textContent = error.message;
    $('#workspace-error').classList.remove('hidden');
  } finally { S.picking = false; }
}

export async function openRewind(checkpointId) {
  S.rewindTarget = null;
  S.rewindStageTarget = null;
  $('#rewind-error').classList.add('hidden');
  $('#rewind-summary').textContent = 'Calculando qué archivos cambiarían…';
  $('#rewind-files').replaceChildren();
  $('#apply-rewind').disabled = true;
  $('#rewind-dialog').showModal();
  try {
    const preview = await post(`/api/tasks/${encodeURIComponent(S.selectedTask.id)}/rewind-preview`, { checkpointId });
    S.rewindTarget = checkpointId;
    const names = { restore: 'RESTAURAR', recreate: 'RECREAR', remove: 'QUITAR' };
    $('#rewind-summary').textContent = preview.changes.length
      ? `El proyecto vuelve al estado anterior a «${preview.prompt}». ${preview.changes.length} archivo(s) cambiarán${preview.truncated ? ' (lista truncada)' : ''} y ${preview.hiddenMessages} mensaje(s) quedarán ocultos.`
      : `No hay cambios de archivos que deshacer desde «${preview.prompt}»; solo se ocultarán ${preview.hiddenMessages} mensaje(s).`;
    for (const change of preview.changes) {
      const row = element('div', 'rewind-file');
      row.append(element('span', `tag ${change.status}`, names[change.status] || change.status), element('span', '', change.path));
      $('#rewind-files').append(row);
    }
    $('#apply-rewind').disabled = false;
  } catch (error) { $('#rewind-summary').textContent = ''; $('#rewind-error').textContent = error.message; $('#rewind-error').classList.remove('hidden'); }
}

/** Rewind the pipeline to one stage: reruns that stage and the later ones, keeping the earlier progress. */

export async function openStageRewind(stageId) {
  S.rewindTarget = null;
  S.rewindStageTarget = null;
  $('#rewind-error').classList.add('hidden');
  $('#rewind-summary').textContent = 'Calculando qué archivos cambiarían…';
  $('#rewind-files').replaceChildren();
  $('#apply-rewind').disabled = true;
  $('#rewind-dialog').showModal();
  try {
    const preview = await post(`/api/tasks/${encodeURIComponent(S.selectedTask.id)}/rewind-stage-preview`, { stageId });
    S.rewindStageTarget = stageId;
    const names = { restore: 'RESTAURAR', recreate: 'RECREAR', remove: 'QUITAR' };
    const stages = Array.isArray(preview.stages) ? preview.stages.join(', ') : stageId;
    $('#rewind-summary').textContent = preview.changes.length
      ? `Vuelve al estado anterior a la etapa «${stageId}». Se reinician ${preview.stages.length} etapa(s) (${stages}) y ${preview.changes.length} archivo(s) cambiarán${preview.truncated ? ' (lista truncada)' : ''}. Las etapas anteriores se conservan.`
      : `No hay cambios de archivos que deshacer antes de «${stageId}»; se reinician estas etapas: ${stages}. Las etapas anteriores se conservan.`;
    for (const change of preview.changes) {
      const row = element('div', 'rewind-file');
      row.append(element('span', `tag ${change.status}`, names[change.status] || change.status), element('span', '', change.path));
      $('#rewind-files').append(row);
    }
    $('#apply-rewind').disabled = false;
  } catch (error) { $('#rewind-summary').textContent = ''; $('#rewind-error').textContent = error.message; $('#rewind-error').classList.remove('hidden'); }
}
