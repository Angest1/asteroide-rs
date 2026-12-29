/**
 * Main-window Picture-in-Picture controls and their settings (`ADR-0007`, `D-023`).
 * Renders only inside the Tauri v2 desktop runtime; hidden in browser-only sessions.
 */
import { onLocaleChange, t } from './i18n.js';
import {
  getPipStatus,
  initRuntime,
  listenTauriEvent,
  pipSyncTheme,
  pipToggle,
  pipUpdatePrefs,
} from './runtime-bridge.js';
import { showNotice } from './ui.js';

const pipState = {
  available: false,
  visible: false,
  triggerMode: 'on_minimize',
  idleOpacityPct: 85,
  idleDimEnabled: true,
};

let onChangeCallback = null;

function paintHeaderButtons() {
  const shortcut = t('shortcuts.pipToggle');
  const tip = pipState.visible
    ? t('header.pipHide', { shortcut })
    : t('header.pipShow', { shortcut });
  for (const btn of document.querySelectorAll('[data-pip-toggle]')) {
    btn.classList.toggle('hidden', !pipState.available);
    btn.setAttribute('aria-pressed', String(pipState.visible));
    btn.classList.toggle('active', pipState.visible);
    btn.title = tip;
    btn.setAttribute('aria-label', tip);
  }
}

function applyStatus(status) {
  if (!status) return;
  pipState.visible = Boolean(status.visible);
  if (status.triggerMode) pipState.triggerMode = status.triggerMode;
  if (typeof status.idleOpacityPct === 'number') pipState.idleOpacityPct = status.idleOpacityPct;
  if (typeof status.idleDimEnabled === 'boolean') pipState.idleDimEnabled = status.idleDimEnabled;
  paintHeaderButtons();
  onChangeCallback?.();
}

export function isPipDesktopAvailable() {
  return pipState.available;
}

export async function togglePipWindow() {
  if (!pipState.available) return;
  try {
    const next = await pipToggle();
    if (next) applyStatus(next);
  } catch {
    showNotice(t('errors.pipToggleFailed'), true);
  }
}

export function syncPipTheme(theme) {
  if (!pipState.available || !theme) return;
  void pipSyncTheme(theme);
}

export const PIP_OPACITY = [70, 85, 95];

export const pipSettings = () => ({ ...pipState });

export async function changePip(prefs) {
  const next = await pipUpdatePrefs(prefs);
  if (next) applyStatus(next);
}

export function initPipControls({ onChange } = {}) {
  onChangeCallback = onChange || null;

  for (const btn of document.querySelectorAll('[data-pip-toggle]')) {
    btn.addEventListener('click', () => void togglePipWindow());
  }
  onLocaleChange(() => paintHeaderButtons());

  window.addEventListener('keydown', (event) => {
    if (!pipState.available) return;
    const mod = event.ctrlKey || event.metaKey;
    if (mod && event.shiftKey && event.key.toLowerCase() === 'p') {
      event.preventDefault();
      void togglePipWindow();
    }
  });

  void initRuntime().then(async (rt) => {
    pipState.available = Boolean(rt?.isTauri);
    paintHeaderButtons();
    if (!pipState.available) return;

    await listenTauriEvent('pip://state', (payload) => applyStatus(payload));
    try {
      const current = await getPipStatus();
      if (current) applyStatus(current);
    } catch { /* ignore */ }
    if (window.SWETheme) syncPipTheme(window.SWETheme.get());
  });
}
