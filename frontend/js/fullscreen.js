/**
 * Full screen (SRP: the two ways of filling the screen, their buttons and keys).
 * - Whole app: the window fills the screen, in the orchestrator and in the radar (F11).
 * - Radar canvas: besides, only the canvas and the side panel stay (F). Esc leaves it.
 */
import { onLocaleChange, t } from './i18n.js';
import { nativeFullscreen } from './runtime-bridge.js';
import { showNotice } from './ui.js';

let screen = false;
let canvas = false;
/** Whether the window already filled the screen when the canvas mode started. */
let screenBefore = false;

function paint() {
  const fsKey = t('shortcuts.fullscreen', null, 'F11');
  for (const button of document.querySelectorAll('[data-app-fullscreen]')) {
    button.setAttribute('aria-pressed', String(screen));
    const tip = screen
      ? t('header.fullscreenExit', { shortcut: fsKey })
      : t('header.fullscreenEnter', { shortcut: fsKey });
    button.title = tip;
    button.setAttribute('aria-label', tip);
  }
  const focus = document.querySelector('#radar-focus-btn');
  if (focus) {
    focus.setAttribute('aria-pressed', String(canvas));
    focus.title = canvas ? t('chat.exitCanvas') : `${t('header.fullscreenEnter', { shortcut: 'F' })}`;
  }
  document.querySelector('#radar-workspace')?.classList.toggle('radar-focus', canvas);
}

async function fillScreen(value) {
  screen = value;
  try {
    const native = nativeFullscreen(value);
    if (native) screen = await native;
    else if (value && !document.fullscreenElement) await document.documentElement.requestFullscreen();
    else if (!value && document.fullscreenElement) await document.exitFullscreen();
  } catch {
    screen = !value;
    showNotice(t('errors.fullscreenFailed'));
  }
  paint();
}

export function toggleAppFullscreen() {
  // Leaving full screen also leaves the canvas mode: it only makes sense filling the screen.
  if (screen) canvas = false;
  return fillScreen(!screen);
}

export function setCanvasFocus(value) {
  if (value === canvas) return Promise.resolve();
  if (value) screenBefore = screen;
  canvas = value;
  paint();
  const wanted = value || screenBefore;
  return wanted === screen ? Promise.resolve() : fillScreen(wanted);
}

const typing = (target) => /^(input|textarea|select)$/i.test(target?.tagName || '') || Boolean(target?.isContentEditable);

export function initFullscreen() {
  for (const button of document.querySelectorAll('[data-app-fullscreen]')) {
    button.addEventListener('click', () => void toggleAppFullscreen());
  }
  document.querySelector('#radar-focus-btn')?.addEventListener('click', () => void setCanvasFocus(!canvas));

  window.addEventListener('keydown', (event) => {
    if (event.repeat) return;
    if (event.key === 'F11') {
      event.preventDefault();
      void toggleAppFullscreen();
      return;
    }
    if (!document.body.classList.contains('radar-open') || document.querySelector('dialog[open]')) return;
    if (event.key === 'Escape' && canvas) {
      event.preventDefault();
      void setCanvasFocus(false);
    } else if (event.key.toLowerCase() === 'f' && !typing(event.target) && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      void setCanvasFocus(!canvas);
    }
  });

  // In a browser, Esc leaves full screen on its own.
  document.addEventListener('fullscreenchange', () => {
    screen = Boolean(document.fullscreenElement);
    if (!screen) canvas = false;
    paint();
  });
  onLocaleChange(() => paint());
  paint();
}
