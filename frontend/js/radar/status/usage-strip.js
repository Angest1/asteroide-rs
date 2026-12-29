/** Usage of every provider over the canvas (`D-075`): its logo and two bars, the short window above the long one. */
import { element, icon } from '../../dom.js';
import { t } from '../../i18n.js';
import { providerLogo } from '../../brand-logos.js';
import { providerMeta } from '../radar-graph.js';
import { morph } from '../radar-morph.js';
import { progress } from './limits-card.js';
import { leftParts, leftPct, limitTone, paceText, roundSpan, shortSpan, spanTag, stripColumns, timeLeft, windowName, windowPair } from './limits-model.js';

/** All about one window in a sentence, for the hint and for screen readers. */
function sentence(w) {
  if (w.expired) return `${windowName(w)}: ${t('limits.noReading')}`;
  const parts = [paceText(w) || leftParts(w).join('')];
  if (w.estimated) parts.push(t('limits.estimated'));
  if (w.resetsAtMs) parts.push(t('limits.resets', { time: shortSpan(w.resetsAtMs - Date.now()) }));
  return `${windowName(w)}: ${parts.join(' · ')}`;
}

function line(w) {
  const tone = w.expired ? 'ok' : limitTone(w.usedPct);
  const row = element('span', `usage-strip-line tone-${tone}`);
  const left = leftPct(w.usedPct);
  const reset = element('small', 'usage-strip-reset');
  if (w.resetsAtMs && !w.expired) reset.append(icon('refresh'), roundSpan(w.resetsAtMs - Date.now()));
  row.append(
    element('small', 'usage-strip-tag', spanTag(w)),
    progress(w.expired ? 0 : left / 100, { tone, mark: w.expired ? null : timeLeft(w), estimated: w.estimated }),
    element('strong', '', w.expired ? '—' : `${w.estimated ? '≈' : ''}${left} %`),
    reset,
  );
  return row;
}

function cell(p, onSelect) {
  const { short, long } = windowPair(p.windows);
  const shown = [short, long].filter(Boolean);
  const btn = element('button', 'usage-strip-cell');
  btn.type = 'button';
  btn.dataset.key = `strip:${p.provider}`;
  btn.title = [providerMeta(p.provider).label, ...shown.map(sentence)].join('\n');
  btn.setAttribute('aria-label', [providerMeta(p.provider).label, ...shown.map(sentence)].join('. '));
  btn.onclick = () => onSelect(p.provider);
  const lines = element('span', 'usage-strip-lines');
  lines.append(...shown.map(line));
  btn.append(providerLogo(p.provider), lines);
  return btn;
}

export class UsageStrip {
  /** `onSize(bottom)`: how far down the card reaches inside the stage, 0 when it is not shown. */
  constructor(host, { onSelect, onSize }) {
    Object.assign(this, { host, onSelect, onSize });
    this.count = 0;
    new ResizeObserver(() => this.measure()).observe(host);
  }

  get shown() {
    return !this.host.classList.contains('hidden');
  }

  render(report, wanted) {
    const providers = (report?.providers || []).filter((p) => p.windows.length);
    this.count = providers.length;
    this.host.classList.toggle('hidden', !wanted || !this.count);
    if (this.shown) morph(this.host, providers.map((p) => cell(p, this.onSelect)));
    this.measure();
  }

  measure() {
    if (this.shown) this.host.style.setProperty('--cols', stripColumns(this.host.clientWidth, this.count));
    this.onSize(this.shown ? this.host.offsetTop + this.host.offsetHeight : 0);
  }
}
