/**
 * What fits in the two bars over the view (`D-066`). Each step gives up something that is still one
 * hint or one click away; no figure is ever hidden. It is measured because values and languages change
 * the widths: a fixed breakpoint would be wrong for one of them.
 */
import { $ } from '../dom.js';
import { onLocaleChange, t } from '../i18n.js';

const SPACE = 'radar-drag-space';
/** Room asked before going back to a wider step, so a figure that changes does not make the bar jump. */
const SLACK = 24;
/** Least width of the open search field: the steps that fold it keep this room for it. */
const SEARCH_OPEN = 112;

/** First step whose width fits in `room`; the last one when none does. */
export function pickFit(widths, room, current = 0) {
  const step = widths.findIndex((width, index) => width <= room - (index < current ? SLACK : 0));
  return step < 0 ? widths.length - 1 : step;
}

const isSearchFolded = (bar) => ['1', '2', '3'].includes(bar.dataset.fit);

/** What the folded search lacks to open: the same when it is open and when it is not. */
function searchRoom(bar) {
  const box = bar.querySelector('.radar-search-box');
  return box && isSearchFolded(bar) ? SEARCH_OPEN - box.getBoundingClientRect().width : 0;
}

function neededWidth(bar) {
  const style = getComputedStyle(bar);
  const items = [...bar.children].filter((node) => node.offsetWidth || node.classList.contains(SPACE));
  const content = items.reduce((sum, node) => sum + (node.classList.contains(SPACE)
    ? parseFloat(getComputedStyle(node).minWidth) || 0
    : node.getBoundingClientRect().width), 0);
  return Math.ceil(content + searchRoom(bar) + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight)
    + Math.max(0, items.length - 1) * (parseFloat(style.columnGap) || 0));
}

function fitBar(bar, steps) {
  const current = Number(bar.dataset.fit) || 0;
  const widths = [];
  for (let step = 0; step < steps; step += 1) {
    bar.dataset.fit = String(step);
    widths.push(neededWidth(bar));
  }
  const next = pickFit(widths, bar.clientWidth, current);
  bar.dataset.fit = String(next);
}

/** The search takes or gives back its room at once; the buttons after it slide to their new place. */
function slideAfterSearch(bar, search, next) {
  if (!search || !next) return;
  const still = window.matchMedia('(prefers-reduced-motion: reduce)');
  let last = null;
  let motion = null;
  new ResizeObserver(() => {
    const now = { folded: isSearchFolded(bar), width: search.getBoundingClientRect().width };
    const by = last?.folded && now.folded ? last.width - now.width : 0;
    last = now;
    if (Math.abs(by) < 1 || still.matches) return;
    // Closed before it finished opening: it goes on from where it is seen.
    const from = by + (motion?.playState === 'running' ? new DOMMatrix(getComputedStyle(next).transform).m41 : 0);
    motion?.cancel();
    motion = next.animate(
      [{ transform: `translateX(${from}px)` }, { transform: 'none' }],
      { duration: by < 0 ? 240 : 180, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
    );
  }).observe(search);
}

/** `held` keeps the step while something of the bar is in use. Returns how to ask for a new measure. */
function bindBarFit(bar, steps, held = () => false) {
  if (!bar) return () => {};
  let frame = 0;
  const run = () => {
    frame = 0;
    // Hidden in canvas mode: there is nothing to measure.
    if (bar.clientWidth && !held()) fitBar(bar, steps);
  };
  const queue = () => { frame ||= requestAnimationFrame(run); };
  const watch = new ResizeObserver(queue);
  for (const node of [bar, ...bar.children]) {
    if (!node.classList.contains(SPACE)) watch.observe(node);
  }
  document.fonts?.ready.then(queue);
  queue();
  return queue;
}

/** The folded filters are one button that says what is filtered and opens the same controls. */
export function syncFiltersLabel(R) {
  const label = $('#radar-filters-label');
  if (!label) return;
  const provider = (R.snapshot?.sources || []).find((s) => s.provider === R.provider)?.displayName || R.provider;
  // The chat always covers 24 hours, so the period does not apply there.
  const period = R.viewMode === 'feed' ? '' : t(`radar.windows.${R.window}`);
  const value = [provider, R.workspace, period].filter(Boolean).join(' · ') || t('common.all');
  if (label.textContent !== value) label.textContent = value;
  // No `title`: its hint would cover the panel that the button opens.
  $('#radar-filters-btn')?.setAttribute('aria-label', t('radar.filtersNow', { value }));
}

/** The keys that used to be listed in the footer are now in the hint of each button (`D-065`). */
function paintShortcuts(keys) {
  for (const [node, key] of keys) {
    const name = node.querySelector('[data-i18n]')?.textContent || node.textContent.trim();
    node.title = `${name} (${key})`;
    node.setAttribute('aria-keyshortcuts', key);
  }
}

export function initRadarHeader(R, viewKeys) {
  const button = $('#radar-filters-btn');
  const isOpen = () => button?.getAttribute('aria-expanded') === 'true';
  bindBarFit($('.radar-topbar'), 4);
  const search = $('.radar-search-box');
  const searching = () => Boolean(search?.matches(':focus-within'));
  const fitFilters = bindBarFit($('#radar-filter-bar'), 5, () => isOpen() || searching());
  search?.addEventListener('focusout', () => fitFilters());
  slideAfterSearch($('#radar-filter-bar'), search, $('#radar-filter-bar .radar-window-group'));
  const toggleFilters = (open) => {
    button?.setAttribute('aria-expanded', String(open));
    if (!open) fitFilters();
  };
  button?.addEventListener('click', () => toggleFilters(!isOpen()));
  document.addEventListener('pointerdown', (e) => { if (isOpen() && !e.target.closest?.('.radar-filters')) toggleFilters(false); });
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !isOpen()) return;
    toggleFilters(false);
    button.focus();
  });

  const letters = { feed: 'C', code: 'E' };
  const keys = [...document.querySelectorAll('.radar-view-tabs [data-radar-view]')].map((tab) => {
    const view = tab.dataset.radarView;
    return [tab, letters[view] || String((viewKeys.indexOf(view) + 1) % 10)];
  });
  const live = $('#radar-filter-bar .radar-window-btn[data-window="live"]');
  if (live) keys.push([live, 'L']);
  paintShortcuts(keys);
  syncFiltersLabel(R);
  onLocaleChange(() => { paintShortcuts(keys); syncFiltersLabel(R); });
}
