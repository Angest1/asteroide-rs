/**
 * Buttons of the window in our own title bar (`D-061`). Only in the desktop app: a browser has its own.
 * Full screen has neither buttons nor a bar to drag, like any other window.
 */
import { onLocaleChange, t } from './i18n.js';
import { initRuntime, windowControl } from './runtime-bridge.js';

const DRAG = 'data-tauri-drag-region';
let available = false;
let maximized = false;
let fullscreen = false;

function paint() {
  document.querySelector('#window-controls')?.classList.toggle('hidden', !available || fullscreen);
  const labels = {
    minimize: t('header.minimize'),
    toggle_maximize: t(maximized ? 'header.restore' : 'header.maximize'),
    close: t('header.close'),
  };
  for (const button of document.querySelectorAll('[data-window-action]')) {
    const label = labels[button.dataset.windowAction];
    button.title = label;
    button.setAttribute('aria-label', label);
  }
  document.querySelector('.window-btn-max')?.classList.toggle('is-maximized', maximized);
}

async function run(action) {
  try {
    const state = await windowControl(action);
    if (typeof state !== 'boolean') return;
    maximized = state;
    paint();
  } catch { /* the window is closing */ }
}

/** `F11` and canvas mode call it. */
export function setWindowFullscreen(value) {
  if (fullscreen === value) return;
  fullscreen = value;
  for (const node of document.querySelectorAll(`[${DRAG}]`)) node.setAttribute(DRAG, String(!value));
  paint();
}

export async function initWindowControls() {
  const runtime = await initRuntime();
  available = Boolean(runtime?.isTauri);
  paint();
  if (!available) return;
  onLocaleChange(paint);
  for (const button of document.querySelectorAll('[data-window-action]')) {
    button.addEventListener('click', () => void run(button.dataset.windowAction));
  }
  // The system can also maximize it: double click on the bar, Win+Up or dragging it to the top.
  let timer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(timer);
    timer = setTimeout(() => void run('state'), 120);
  });
  void run('state');
}
