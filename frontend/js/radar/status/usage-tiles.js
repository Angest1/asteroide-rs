/** Usage at a glance: a card for each provider, with its short and its long window side by side. */
import { element, icon, svgNode } from '../../dom.js';
import { t } from '../../i18n.js';
import { providerLogo } from '../../brand-logos.js';
import { providerMeta } from '../radar-graph.js';
import { actionIcon } from '../radar-icons.js';
import { leftFigure, progress } from './limits-card.js';
import { leftParts, leftPct, limitTone, paceText, roundSpan, shortSpan, timeLeft, windowName, windowPair } from './limits-model.js';

const nameOf = (w) => (w.windowKey === 'premium_interactions' ? t('limits.window.month') : windowName({ ...w, group: null }));

function ring(place, w) {
  const at = 'cx="50" cy="50" r="42" pathLength="100"';
  const share = w.expired ? 0 : leftPct(w.usedPct);
  const fill = share
    ? `<circle class="ring-fill is-${place} is-${limitTone(w.usedPct)}${w.estimated ? ' is-estimated' : ''}" ${at} stroke-dasharray="${share} 100"/>`
    : '';
  const dial = element('span', 'ring-dial');
  dial.append(
    svgNode(`<svg viewBox="0 0 100 100" aria-hidden="true"><circle class="ring-track${!w.expired && !share ? ' is-empty' : ''}" ${at}/>${fill}</svg>`),
    element('strong', '', w.expired ? '—' : `${share} %`),
  );
  if (!w.expired) dial.append(element('small', 'left-word', t('limits.leftWord')));
  return dial;
}

/** One window: its gauge, its name and when it starts again. */
function gauge(place, w, mode) {
  const box = element('span', `usage-gauge is-${place} is-${mode}`);
  box.dataset.key = place;
  const left = w.resetsAtMs && !w.expired ? shortSpan(w.resetsAtMs - Date.now()) : '';
  const foot = element('small', 'usage-reset');
  if (left) foot.append(icon('refresh'), element('span', '', left));
  else if (w.expired) foot.textContent = t('limits.noReading');
  if (left) foot.title = t('limits.resets', { time: left });
  const name = element('span', 'usage-name', nameOf(w));
  if (mode === 'rings') {
    const text = element('span', 'usage-gauge-text');
    text.append(name, foot);
    if (w.estimated && !w.expired) text.append(element('small', 'usage-reset', t('limits.estimated')));
    box.append(ring(place, w), text);
    return box;
  }
  const head = element('span', 'usage-bar-head');
  head.append(name, leftFigure(w));
  box.append(head, progress(w.expired ? 0 : leftPct(w.usedPct) / 100, {
    tone: w.expired ? 'ok' : limitTone(w.usedPct), mark: w.expired ? null : timeLeft(w), estimated: w.estimated, label: nameOf(w), hint: paceText(w),
  }), foot);
  return box;
}

export function usageTile(p, mode, onSelect) {
  const { short, long, top } = windowPair(p.windows);
  const name = providerMeta(p.provider).label;
  const tile = element('button', 'usage-tile');
  tile.type = 'button';
  tile.dataset.key = `use:${p.provider}`;
  const shown = [short, long].filter(Boolean);
  tile.setAttribute('aria-label', [
    name, ...shown.map((w) => `${windowName(w)} ${w.expired ? t('limits.noReading') : leftParts(w).join('')}`), t('limits.more'),
  ].join(', '));
  tile.onclick = () => onSelect(p.provider);

  const head = element('span', 'usage-head');
  head.append(providerLogo(p.provider), element('strong', '', name));
  if (shown[0]?.group) head.append(element('small', 'muted', shown[0].group));
  // Said with the name of its window: there are two on the card.
  const alarm = [top, short, long].find((w) => w && !w.expired && (limitTone(w.usedPct) !== 'ok' || w.forecast?.kind === 'fillsIn'));
  if (alarm || p.probe?.error) {
    const note = element('small', `usage-alert tone-${alarm ? limitTone(alarm.usedPct) : 'warn'}`);
    let text = t('limits.probeFailed');
    if (alarm?.forecast?.kind === 'fillsIn') text = t('limits.fillsShort', { window: nameOf(alarm), time: roundSpan(alarm.forecast.ms) });
    else if (alarm) text = t(alarm.usedPct >= 100 ? 'limits.fullShort' : 'limits.nearShort', { window: nameOf(alarm) });
    note.append(actionIcon('alert'), element('span', '', text));
    note.title = text;
    head.append(note);
  }
  head.append(icon('chevron-right', 'usage-open'));
  const row = element('span', 'usage-gauges');
  if (short) row.append(gauge('short', short, mode));
  if (long) row.append(gauge('long', long, mode));
  if (!shown.length) row.append(element('small', 'muted', t('limits.noData')));
  tile.append(head, row);
  return tile;
}
