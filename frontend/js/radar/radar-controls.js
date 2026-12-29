/** Radar stage controls, tooltips, keyboard shortcuts, and view-tab chrome. */
import { $, element } from '../dom.js';
import { tPlural } from '../i18n.js';
import { phaseLabel } from './radar-graph.js';
import { actionIcon } from './radar-icons.js';
import { getMediaThumbDataUrl } from './radar-media-thumbs.js';
import { nodeName, preview } from './radar-model.js';
import { initRadarHeader } from './radar-header.js';
import { startSparkline } from './radar-kpi.js';
import { bindSummaryDetail } from './radar-summary.js';

export const VIEW_KEYS = ['graph', 'opsfloor', 'matrix', 'coupling', 'telemetry', 'mindmap', 'treemap', 'sankey', 'pulse', 'cortex3d', 'feed', 'code'];
export const ZOOMABLE_VIEWS = new Set(['graph', 'cortex3d', 'mindmap']);
export const LEGEND_VIEWS = new Set(['graph', 'cortex3d', 'mindmap', 'treemap', 'coupling']);

const VIEW_ICONS = {
  graph: 'compass',
  opsfloor: 'bot',
  matrix: 'clock',
  coupling: 'alert',
  telemetry: 'checklist',
  mindmap: 'sparkles',
  treemap: 'folder',
  sankey: 'layers',
  pulse: 'activity',
  cortex3d: 'globe',
  feed: 'message',
  code: 'file',
};

const TIP_GAP = 14;

/** Where the tooltip goes: beside the pointer, on its other side when it does not fit, never outside. */
export function tooltipPlace(point, box, stage) {
  const side = (at, size, room) => {
    const after = at + TIP_GAP;
    const start = after + size <= room - 4 ? after : at - TIP_GAP - size;
    return Math.round(Math.max(4, Math.min(start, room - size - 4)));
  };
  return { left: side(point.x, box.width, stage.width), top: side(point.y, box.height, stage.height) };
}

/** `sx`, `sy`: point inside the canvas of the view, which can start beside the floating panel. */
export function renderNodeTooltip(node, sx, sy) {
  const tip = $('#radar-tooltip');
  if (!tip) return;
  if (!node) { tip.classList.add('hidden'); return; }
  tip.classList.remove('hidden');
  const thumbUrl = node.kind === 'file' ? getMediaThumbDataUrl(node.fullPath || node.label) : '';
  let thumbNode = '';
  if (thumbUrl) {
    const img = document.createElement('img');
    img.className = 'radar-tooltip-thumb';
    img.src = thumbUrl;
    img.width = 192;
    img.height = 128;
    img.alt = '';
    thumbNode = img;
  }
  tip.replaceChildren(
    thumbNode,
    element('strong', '', nodeName(node)),
    element('div', 'muted', [node.phase ? phaseLabel(node.phase) : '', node.eventCount ? tPlural('graph.eventsCount', node.eventCount) : ''].filter(Boolean).join(' · ')),
    node.fullPath || node.subtitle ? element('div', 'radar-mono radar-clip-4', preview(node.fullPath || node.subtitle)) : '',
  );
  const stage = tip.parentElement.getBoundingClientRect();
  const box = tip.getBoundingClientRect();
  const canvas = tip.parentElement.querySelector('.radar-view-panel:not(.hidden) .radar-canvas')?.getBoundingClientRect() || stage;
  const at = tooltipPlace({ x: sx + canvas.left - stage.left, y: sy + canvas.top - stage.top }, box, stage);
  tip.style.left = `${at.left}px`;
  tip.style.top = `${at.top}px`;
}

export function decorateRadarChrome(R) {
  for (const tab of document.querySelectorAll('.radar-view-tabs [data-radar-view]')) {
    tab.prepend(actionIcon(VIEW_ICONS[tab.dataset.radarView]));
  }
  for (const item of document.querySelectorAll('.radar-more-item')) {
    item.querySelector('strong')?.prepend(actionIcon(VIEW_ICONS[item.dataset.radarView]));
  }
  bindSummaryDetail($('#radar-kpi-strip'), startSparkline);
  for (const label of document.querySelectorAll('.radar-kpi-label[data-icon]')) {
    const text = element('span', 'radar-kpi-label-text', label.textContent);
    if (label.dataset.i18n) {
      text.dataset.i18n = label.dataset.i18n;
      delete label.dataset.i18n;
    }
    label.replaceChildren(actionIcon(label.dataset.icon), text);
  }
  initRadarHeader(R, VIEW_KEYS);
}

export function bindArrowKeys(host, selector) {
  host?.addEventListener('keydown', (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    const tabs = [...host.querySelectorAll(selector)];
    const next = tabs[(tabs.indexOf(document.activeElement) + step + tabs.length) % tabs.length];
    if (!next) return;
    e.preventDefault();
    next.focus();
    next.click();
  });
}

export function toggleMoreMenu(open) {
  const menu = $('#radar-more-menu');
  if (!menu) return;
  menu.classList.toggle('hidden', !open);
  $('#radar-more-btn')?.setAttribute('aria-expanded', String(open));
}

export function syncWindowButtons(R) {
  for (const b of document.querySelectorAll('.radar-window-btn[data-window]')) {
    const active = b.dataset.window === R.window;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', String(active));
  }
}

export function bindRadarStageControls(R, { setRadarViewMode, refreshRadarNow, activeCanvasView, syncFrameButton }) {
  for (const btn of document.querySelectorAll('[data-radar-view]')) {
    btn.addEventListener('click', () => { setRadarViewMode(btn.dataset.radarView); toggleMoreMenu(false); });
  }
  bindArrowKeys($('.radar-view-tabs'), '.radar-view-btn');
  $('#radar-more-btn')?.addEventListener('click', () => toggleMoreMenu($('#radar-more-menu')?.classList.contains('hidden')));
  document.addEventListener('pointerdown', (e) => { if (!e.target.closest?.('.radar-more')) toggleMoreMenu(false); });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#radar-more-menu')?.classList.contains('hidden')) {
      toggleMoreMenu(false);
      $('#radar-more-btn')?.focus();
    }
  });

  for (const btn of document.querySelectorAll('.radar-window-btn[data-window]')) {
    btn.addEventListener('click', () => {
      R.window = btn.dataset.window || 'live';
      R.liveOnly = R.window === 'live';
      syncWindowButtons(R);
      void refreshRadarNow(true);
    });
  }

  $('#radar-empty-show-history')?.addEventListener('click', () => {
    R.liveOnly = false;
    R.window = '24h';
    syncWindowButtons(R);
    void refreshRadarNow(true);
  });

  $('#radar-workspace-filter')?.addEventListener('input', (e) => {
    R.workspace = e.target.value || '';
    clearTimeout(R.filterTimer);
    R.filterTimer = setTimeout(() => void refreshRadarNow(true), 250);
  });

  $('#radar-zoom-in')?.addEventListener('click', () => activeCanvasView()?.zoomBy?.(1.2));
  $('#radar-zoom-out')?.addEventListener('click', () => activeCanvasView()?.zoomBy?.(0.83));
  $('#radar-zoom-fit')?.addEventListener('click', () => activeCanvasView()?.fitToView?.());
  document.querySelector('.radar-stage')?.addEventListener('radar-autoframe', syncFrameButton);
  $('#radar-refresh-btn')?.addEventListener('click', () => void refreshRadarNow(false));

  window.addEventListener('keydown', (e) => {
    const tag = (e.target?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.ctrlKey || e.metaKey || e.altKey || document.querySelector('dialog[open]')) return;
    if (e.key >= '1' && e.key <= '9') setRadarViewMode(VIEW_KEYS[Number(e.key) - 1]);
    else if (e.key === '0') setRadarViewMode(VIEW_KEYS[9]);
    else if (e.key.toLowerCase() === 'c') setRadarViewMode('feed');
    else if (e.key.toLowerCase() === 'e') setRadarViewMode('code');
    else if (e.key.toLowerCase() === 'l' && R.viewMode !== 'code') {
      R.liveOnly = !R.liveOnly;
      R.window = R.liveOnly ? 'live' : '24h';
      syncWindowButtons(R);
      void refreshRadarNow(true);
    }
  });
}
