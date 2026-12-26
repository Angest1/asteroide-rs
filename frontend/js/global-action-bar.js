/**
 * GlobalActionBar (SRP: unified top-right action bar controls).
 * Compact icon-only global controls: refresh, theme, PiP, fullscreen, settings, and right drawer.
 */
import { icon } from './dom.js';
import { onLocaleChange, t } from './i18n.js';
import { syncPipTheme } from './pip-controls.js';

let activeThemeCallback = null;

function paintThemeButtons() {
  const theme = window.SWETheme ? window.SWETheme.get() : 'cosmic';
  const iconName = theme === 'cosmic' ? 'sparkles' : theme === 'gray' ? 'moon' : 'sun';
  const labelKey = theme === 'cosmic'
    ? 'header.themeCosmic'
    : theme === 'gray'
      ? 'header.themeGray'
      : 'header.themeLight';
  const label = t(labelKey, null, t('header.themeToggle'));

  for (const btn of document.querySelectorAll('[data-theme-toggle]')) {
    btn.replaceChildren(icon(iconName));
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }
}

export function paintGlobalActionBar() {
  const refreshBtn = document.querySelector('#radar-refresh-btn');
  if (refreshBtn) {
    const tip = t('header.refreshTelemetry');
    refreshBtn.title = tip;
    refreshBtn.setAttribute('aria-label', tip);
  }

  const exportBtn = document.querySelector('#export-chat');
  if (exportBtn) {
    const tip = t('header.exportChat');
    exportBtn.title = tip;
    exportBtn.setAttribute('aria-label', tip);
  }

  for (const btn of document.querySelectorAll('[data-app-menu-trigger]')) {
    btn.title = t('header.settings');
    btn.setAttribute('aria-label', t('header.settingsAria'));
  }

  const panelCtrl = document.querySelector('#toggle-control');
  if (panelCtrl) {
    panelCtrl.title = t('header.controlPanel');
    panelCtrl.setAttribute('aria-label', t('header.controlPanelAria'));
  }

  paintThemeButtons();
}

export function initGlobalActionBar({ onThemeChange, onOpenMenu } = {}) {
  activeThemeCallback = onThemeChange || null;

  for (const btn of document.querySelectorAll('[data-theme-toggle]')) {
    btn.addEventListener('click', () => {
      if (!window.SWETheme) return;
      const next = window.SWETheme.toggle();
      syncPipTheme(next);
      paintThemeButtons();
      activeThemeCallback?.(next);
    });
  }

  for (const btn of document.querySelectorAll('[data-app-menu-trigger]')) {
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      onOpenMenu?.(event.currentTarget);
    });
  }

  if (window.matchMedia) {
    const scheme = window.matchMedia('(prefers-color-scheme: light)');
    scheme.addEventListener?.('change', () => paintThemeButtons());
  }

  onLocaleChange(() => paintGlobalActionBar());
  paintGlobalActionBar();
}
