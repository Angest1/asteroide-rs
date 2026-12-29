/** Read-only active workspace switcher and local data reset. */
import { S, currentWorkspace } from './state.js';
import { post } from './api.js';
import { pickNativeFolder } from './runtime-bridge.js';
import { showNotice } from './ui.js';
import { $, element, icon } from './dom.js';
import { workspaceLabel } from './format.js';
import { t } from './i18n.js';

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
  if (!projects.length) S.projectMenu.append(element('div', 'app-menu-empty', t('inspector.noDetectedProjects')));
  for (const path of projects) {
    const active = path.toLowerCase() === current;
    const item = element('button', `app-menu-item${active ? ' selected' : ''}`);
    item.type = 'button';
    item.setAttribute('role', 'menuitem');
    item.dataset.project = path;
    item.title = path;
    item.append(icon(active ? 'check' : 'folder'), element('span', 'app-menu-item-label', workspaceLabel(path)));
    if (active) item.append(element('span', 'app-menu-item-meta', t('inspector.activeTag')));
    S.projectMenu.append(item);
  }
  S.projectMenu.append(element('div', 'app-menu-separator'));
  const choose = element('button', 'app-menu-item');
  choose.type = 'button';
  choose.setAttribute('role', 'menuitem');
  choose.dataset.project = '__choose__';
  choose.append(icon('folder'), element('span', 'app-menu-item-label', t('inspector.chooseAnotherFolder')));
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
    const nativePicked = await pickNativeFolder(currentWorkspace(), t('inspector.selectFolderTitle'));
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
