/** Settings window: one section at a time, chosen on the left. */
import { post } from './api.js';
import { confirmDialog } from './confirm.js';
import { clearAllLocalData } from './dialogs.js';
import { $, element, icon } from './dom.js';
import { getAvailableLocales, getLocalePref, onLocaleChange, setLocale, t } from './i18n.js';
import { PIP_OPACITY, changePip, isPipDesktopAvailable, pipSettings } from './pip-controls.js';
import { getRuntime, openLocalesFolder } from './runtime-bridge.js';
import { showNotice } from './ui.js';

const SECTIONS = {
  general: { icon: 'settings', title: 'settings.nav.general', sub: 'settings.generalSub' },
  sources: { icon: 'eye', title: 'sources.title', sub: 'sources.subtitle' },
  telemetry: { icon: 'zap', title: 'settings.nav.telemetry', sub: 'telemetry.subtitle' },
  pip: { icon: 'external-link', title: 'settings.pipHeading', sub: 'settings.pipSub' },
  data: { icon: 'shield', title: 'settings.nav.data', sub: 'settings.dataSub' },
};
const THEMES = ['cosmic', 'gray', 'light'];

let current = 'general';
let ctx = {};
let refocus = '';

/** One setting: what it is on the left, its control on the right. */
function row(title, hint, ...controls) {
  const box = element('div', 'settings-row');
  const text = element('div', 'settings-row-text');
  text.append(element('strong', '', title));
  if (hint) text.append(element('small', 'muted', hint));
  const side = element('div', 'settings-row-side');
  side.append(...controls);
  box.append(text, side);
  return box;
}

function card(title, ...rows) {
  const box = element('section', 'telemetry-section');
  if (title) box.append(element('h4', 'settings-card-title', title));
  box.append(...rows);
  return box;
}

function button(label, onclick, danger = false) {
  const btn = element('button', `telemetry-btn-subtle${danger ? ' is-danger' : ''}`, label);
  btn.type = 'button';
  btn.onclick = onclick;
  return btn;
}

/** The choices of one setting. `options`: `[value, label, extra node]`. */
function choices(id, label, value, options, onPick) {
  const group = element('div', 'settings-choices');
  group.setAttribute('role', 'radiogroup');
  group.setAttribute('aria-label', label);
  options.forEach(([option, text, extra], i) => {
    const on = option === value;
    const btn = element('button', 'settings-choice');
    btn.type = 'button';
    btn.dataset.pick = `${id}:${option}`;
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(on));
    btn.tabIndex = on || (!options.some(([o]) => o === value) && i === 0) ? 0 : -1;
    if (extra) btn.append(extra);
    btn.append(element('span', '', text));
    btn.onclick = async () => {
      await onPick(option);
      refocus = btn.dataset.pick;
      render();
    };
    group.append(btn);
  });
  group.onkeydown = (e) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const all = [...group.children];
    all[(all.indexOf(document.activeElement) + step + all.length) % all.length].click();
  };
  return group;
}

function swatch(theme) {
  const box = element('span', 'settings-swatch');
  box.dataset.theme = theme;
  return box;
}

function generalPane() {
  const theme = window.SWETheme?.get() || 'cosmic';
  const themes = choices('theme', t('common.theme'), theme, THEMES.map((id) => [id, t(`settings.theme.${id}`), swatch(id)]), (id) => {
    window.SWETheme?.set(id);
    ctx.onTheme?.(id);
  });
  const locales = [['auto', t('settings.languageAuto')], ...getAvailableLocales().map((l) => [l.code, l.nativeName || l.name || l.code])];
  const language = choices('locale', t('settings.languageHeading'), getLocalePref(), locales, async (code) => {
    await setLocale(code);
    try { await post('/api/telemetry/config', { locale: code }); } catch { /* the page keeps its own copy */ }
  });
  const rows = [row(t('settings.languageHeading'), t('telemetry.languageHint'), language)];
  if (getRuntime()?.isTauri) {
    rows.push(row(t('settings.localesTitle'), t('settings.localesHint'), button(t('settings.openLocalesFolder'), async () => {
      try {
        const path = await openLocalesFolder();
        if (path) showNotice(t('settings.localesFolderOpened', { path }));
      } catch { showNotice(t('errors.localesOpenFailed'), true); }
    })));
  }
  return [card(t('settings.look'), row(t('common.theme'), t('settings.themeHint'), themes), ...rows)];
}

function pipPane() {
  const pip = pipSettings();
  const modes = [['on_minimize', 'pipOnMinimize'], ['on_blur', 'pipOnBlur'], ['manual', 'pipManual']];
  const hint = modes.find(([id]) => id === pip.triggerMode)?.[1];
  const shortcut = t('shortcuts.pipToggle');
  const opacity = pip.idleDimEnabled ? pip.idleOpacityPct : 100;
  return [card(
    '',
    row(t('settings.pipWhen'), hint ? t(`settings.${hint}Title`, { shortcut }) : '', choices('pip', t('settings.pipWhen'), pip.triggerMode, modes.map(([id, key]) => [id, t(`settings.${key}`)]), (id) => changePip({ triggerMode: id }))),
    row(t('settings.pipIdle'), t('settings.pipIdleOpacityTitle'), choices('dim', t('settings.pipIdle'), opacity, [...PIP_OPACITY, 100].map((n) => [n, `${n} %`]), (n) => changePip(n === 100 ? { idleDimEnabled: false } : { idleOpacityPct: n, idleDimEnabled: true }))),
  )];
}

function dataPane() {
  return [card(
    t('settings.dataLocal'),
    row(t('settings.historyTitle'), t('settings.clearRadarHistoryMsg'), button(t('settings.clearRadarHistory'), async () => {
      const ok = await confirmDialog({
        title: t('settings.clearRadarHistory'),
        message: t('settings.clearRadarHistoryMsg'),
        confirmText: t('common.confirm'),
        cancelText: t('common.cancel'),
        variant: 'danger',
      });
      if (!ok) return;
      try {
        await post('/api/radar/clear', { confirm: true });
        await ctx.onHistoryCleared?.();
        showNotice(t('settings.radarHistoryCleared'));
      } catch (err) { showNotice(err.message, true); }
    }, true)),
    row(t('settings.prefsTitle'), t('settings.prefsHint'), button(t('settings.resetPrefs'), () => { clearAllLocalData(); window.location.reload(); })),
  )];
}

const PANES = { general: generalPane, pip: pipPane, data: dataPane };

function render() {
  const pip = $('#settings-tab-pip');
  pip.classList.toggle('hidden', !isPipDesktopAvailable());
  if (current === 'pip' && !isPipDesktopAvailable()) current = 'general';
  for (const tab of document.querySelectorAll('.settings-tab')) {
    const on = tab.dataset.section === current;
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
  }
  for (const pane of document.querySelectorAll('.settings-pane')) pane.classList.toggle('hidden', pane.dataset.section !== current);
  $('#settings-section-title').textContent = t(SECTIONS[current].title);
  $('#settings-section-sub').textContent = t(SECTIONS[current].sub);
  if (PANES[current]) $(`#settings-pane-${current}`).replaceChildren(...PANES[current]());
  if (refocus) document.querySelector(`[data-pick="${refocus}"]`)?.focus();
  refocus = '';
}

function show(section) {
  current = section;
  render();
  $('.settings-body').scrollTop = 0;
  ctx.onSection?.($('#settings-dialog').open ? current : '');
}

/** Something outside changed, such as the floating window being closed. */
export function syncSettings() {
  if ($('#settings-dialog')?.open) render();
}

export function openSettings(section = current) {
  const dialog = $('#settings-dialog');
  if (!dialog.open) dialog.showModal();
  show(section);
  $(`#settings-tab-${current}`).focus();
}

/** `ctx`: `onSection(name or empty)`, `onTheme(theme)`, `onHistoryCleared()`. */
export function initSettings(handlers) {
  ctx = handlers;
  const dialog = $('#settings-dialog');
  const tabs = $('#settings-tabs');
  for (const tab of tabs.children) {
    tab.prepend(icon(SECTIONS[tab.dataset.section].icon));
    tab.onclick = () => show(tab.dataset.section);
  }
  tabs.addEventListener('keydown', (e) => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const all = [...tabs.children].filter((tab) => !tab.classList.contains('hidden'));
    const next = all[(all.indexOf(document.activeElement) + step + all.length) % all.length];
    show(next.dataset.section);
    next.focus();
  });
  $('#settings-close-btn').onclick = () => dialog.close();
  dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
  dialog.addEventListener('close', () => ctx.onSection?.(''));
  onLocaleChange(syncSettings);
}
