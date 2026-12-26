/** App settings menu and read-only active workspace switcher. */
import { S, currentWorkspace } from './state.js';
import { post } from './api.js';
import { pickNativeFolder } from './runtime-bridge.js';
import { showNotice } from './ui.js';
import { $, element, icon } from './dom.js';
import { workspaceLabel } from './format.js';
import { t } from './i18n.js';

let activeAppMenuTrigger = null;
let workspaceChangedCallback = null;

export function setWorkspaceChangedHandler(fn) {
  workspaceChangedCallback = fn;
}

export function clearAllLocalData() {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('swe-') || key.startsWith('asteroide.')) localStorage.removeItem(key);
    }
    for (const key of Object.keys(sessionStorage)) {
      if (key.startsWith('swe-') || key.startsWith('asteroide')) sessionStorage.removeItem(key);
    }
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
  const input = $('#workspace-input');
  if (input) input.value = currentWorkspace();
  const err = $('#workspace-error');
  if (err) { err.textContent = ''; err.classList.add('hidden'); }
  $('#workspace-dialog')?.showModal();
}

function detectedProjectPaths() {
  const seen = new Map();
  for (const p of S.detectedWorkspaces || []) {
    if (p) seen.set(String(p).toLowerCase(), p);
  }
  for (const s of S.radarSnapshot?.sessions || []) {
    if (s.workspacePath) seen.set(String(s.workspacePath).toLowerCase(), s.workspacePath);
  }
  const cur = currentWorkspace();
  if (cur) seen.set(cur.toLowerCase(), cur);
  return [...seen.values()].sort((a, b) => workspaceLabel(a).localeCompare(workspaceLabel(b)) || a.localeCompare(b));
}

export function buildProjectMenu() {
  const current = currentWorkspace().toLowerCase();
  S.projectMenu.replaceChildren();
  const projects = detectedProjectPaths();
  if (!projects.length) S.projectMenu.append(element('div', 'app-menu-empty', t('inspector.noDetectedProjects', null, 'Sin proyectos detectados.')));
  for (const path of projects) {
    const active = path.toLowerCase() === current;
    const item = element('button', `app-menu-item${active ? ' selected' : ''}`);
    item.type = 'button';
    item.setAttribute('role', 'menuitem');
    item.dataset.project = path;
    item.title = path;
    item.append(icon(active ? 'check' : 'folder'), element('span', 'app-menu-item-label', workspaceLabel(path)));
    if (active) item.append(element('span', 'app-menu-item-meta', t('inspector.activeTag', null, 'activo')));
    S.projectMenu.append(item);
  }
  S.projectMenu.append(element('div', 'app-menu-separator'));
  const choose = element('button', 'app-menu-item');
  choose.type = 'button';
  choose.setAttribute('role', 'menuitem');
  choose.dataset.project = '__choose__';
  choose.append(icon('folder'), element('span', 'app-menu-item-label', t('inspector.chooseAnotherFolder', null, 'Elegir otra carpeta…')));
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
    await workspaceChangedCallback?.(result.workspacePath);
  } catch (error) {
    showNotice(error.message, true);
  }
}

export async function pickWorkspaceFolder() {
  closeProjectMenu();
  if (S.picking) return;
  S.picking = true;
  try {
    const nativePicked = await pickNativeFolder(currentWorkspace(), t('inspector.selectFolderTitle', null, 'Seleccionar carpeta del proyecto'));
    if (nativePicked !== undefined) {
      if (nativePicked) {
        const res = await post('/api/workspace/select', { workspacePath: nativePicked });
        await workspaceChangedCallback?.(res.workspacePath);
      }
      return;
    }
    openWorkspaceDialog();
  } catch (error) {
    openWorkspaceDialog();
    const err = $('#workspace-error');
    if (err) { err.textContent = error.message; err.classList.remove('hidden'); }
  } finally {
    S.picking = false;
  }
}
