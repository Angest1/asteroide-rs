/**
 * Main-window Picture-in-Picture controls and Settings menu entries (`ADR-0007`, `D-023`).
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

const OPACITY_LEVELS = [70, 85, 95];

const pipState = {
  available: false,
  visible: false,
  triggerMode: 'on_minimize',
  idleOpacityPct: 85,
  idleDimEnabled: true,
};

let onChangeCallback = null;

function paintHeaderButtons() {
  const shortcut = t('shortcuts.pipToggle', null, 'Ctrl+Shift+P');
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

/** Menu items appended to the main Settings menu (`#app-menu-btn`). */
export function buildPipMenuItems() {
  const hidden = () => !pipState.available;
  const setMode = async (mode) => {
    const next = await pipUpdatePrefs({ triggerMode: mode });
    if (next) applyStatus(next);
  };
  const nextOpacityLevel = () => {
    const idx = OPACITY_LEVELS.indexOf(pipState.idleOpacityPct);
    return OPACITY_LEVELS[(idx + 1) % OPACITY_LEVELS.length];
  };

  return [
    { separator: true, hidden },
    { heading: () => t('settings.pipHeading'), hidden },
    {
      id: 'pip-mode-minimize',
      label: () => t('settings.pipOnMinimize'),
      title: () => t('settings.pipOnMinimizeTitle'),
      hidden,
      radio: true,
      checked: () => pipState.triggerMode === 'on_minimize',
      set: () => setMode('on_minimize'),
    },
    {
      id: 'pip-mode-blur',
      label: () => t('settings.pipOnBlur'),
      title: () => t('settings.pipOnBlurTitle'),
      hidden,
      radio: true,
      checked: () => pipState.triggerMode === 'on_blur',
      set: () => setMode('on_blur'),
    },
    {
      id: 'pip-mode-manual',
      label: () => t('settings.pipManual'),
      title: () => t('settings.pipManualTitle', { shortcut: t('shortcuts.pipToggle', null, 'Ctrl+Shift+P') }),
      hidden,
      radio: true,
      checked: () => pipState.triggerMode === 'manual',
      set: () => setMode('manual'),
    },
    {
      id: 'pip-idle-dim',
      label: () => t('settings.pipIdleOpacity', { pct: pipState.idleOpacityPct }),
      title: () => t('settings.pipIdleOpacityTitle'),
      hidden,
      checked: () => pipState.idleDimEnabled,
      set: async (on) => {
        const next = await pipUpdatePrefs({ idleDimEnabled: on });
        if (next) applyStatus(next);
      },
    },
    {
      id: 'pip-idle-level',
      label: () => t('settings.pipChangeOpacity'),
      hint: () => `${pipState.idleOpacityPct}%`,
      title: () => t('settings.pipChangeOpacityTitle'),
      hidden,
      checked: () => false,
      stayOpen: true,
      set: async () => {
        const next = await pipUpdatePrefs({
          idleOpacityPct: nextOpacityLevel(),
          idleDimEnabled: true,
        });
        if (next) applyStatus(next);
      },
    },
  ];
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
