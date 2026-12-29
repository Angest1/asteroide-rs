/** Usage limits of every provider: bars, forecast, source, evolution and the Claude plugin. */
import { element, icon, svgNode } from '../../dom.js';
import { fmtTokens, stamp } from '../../format.js';
import { t } from '../../i18n.js';
import { providerLogo } from '../../brand-logos.js';
import { providerMeta } from '../radar-graph.js';
import { actionIcon } from '../radar-icons.js';
import { chartRuns, forecastText, leftParts, leftPct, limitTone, paceText, shortSpan, splitProviders, timeLeft, windowName, windowPair } from './limits-model.js';
import { usageTile } from './usage-tiles.js';

const CHART_W = 300;
const CHART_H = 44;
const PAD = 4;

export function agoText(ms) {
  const span = Date.now() - ms;
  return span < 60_000 ? t('limits.justNow') : t('limits.ago', { time: shortSpan(span) });
}

export function progress(share, { tone = 'ok', mark = null, estimated = false, label = '', hint = '' } = {}) {
  const bar = element('div', `status-bar is-${tone}${estimated ? ' is-estimated' : ''}`);
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', '100');
  bar.setAttribute('aria-valuenow', String(Math.round(share * 100)));
  if (label) bar.setAttribute('aria-label', label);
  if (hint) {
    bar.title = hint;
    bar.setAttribute('aria-valuetext', hint);
  }
  const fill = element('span', 'status-bar-fill');
  fill.style.transform = `translateX(${(Math.min(1, Math.max(0, share)) - 1) * 100}%)`;
  const track = element('span', 'status-bar-track');
  track.append(fill);
  bar.append(track);
  if (mark !== null) {
    const tick = element('span', 'status-bar-mark');
    tick.style.left = `${mark * 100}%`;
    bar.append(tick);
  }
  return bar;
}

/** What the vertical mark of the bars means. Nothing when no bar has one. */
function markLegend(windows) {
  if (!windows.some((w) => !w.expired && timeLeft(w) !== null)) return null;
  const line = element('small', 'muted limit-mark-legend');
  line.dataset.key = 'mark-legend';
  line.append(element('span', 'limit-mark-sample'), element('span', '', t('limits.markLegend')));
  return line;
}

/** What is left, said with its word so it is not taken for what was used. */
export function leftFigure(w, className = '') {
  const box = element('strong', className);
  if (w.expired) box.append('—');
  else {
    const [before, pct, after] = leftParts(w);
    if (before) box.append(element('span', 'left-word', before));
    box.append(element('span', '', pct));
    if (after) box.append(element('span', 'left-word', after));
  }
  return box;
}

function windowRow(provider, w) {
  const name = windowName(w);
  const row = element('div', `limit-window${w.expired ? ' is-expired' : ''}`);
  row.dataset.key = `win:${w.windowKey}`;
  const head = element('div', 'limit-window-head');
  head.append(element('span', 'limit-name', name), leftFigure(w, 'limit-pct'));
  row.append(head);
  if (w.expired) {
    row.append(
      progress(0, { label: `${providerMeta(provider).label} ${name}` }),
      element('small', 'muted', w.resetsAtMs
        ? t('limits.restarted', { time: shortSpan(Date.now() - w.resetsAtMs) })
        : t('limits.old')),
    );
    return row;
  }
  const tone = limitTone(w.usedPct);
  row.append(progress(leftPct(w.usedPct) / 100, {
    tone, mark: timeLeft(w), estimated: w.estimated, label: `${providerMeta(provider).label} ${name}`, hint: paceText(w),
  }));
  const foot = element('small', `limit-foot tone-${tone}`);
  if (tone !== 'ok' || w.forecast?.kind === 'fillsIn') foot.append(actionIcon('alert'));
  const parts = [forecastText(w), w.resetsAtMs ? t('limits.resets', { time: shortSpan(w.resetsAtMs - Date.now()) }) : ''];
  foot.append(element('span', '', parts.filter(Boolean).join(' · ')));
  if (w.resetsAtMs) foot.title = stamp(w.resetsAtMs);
  row.append(foot);
  return row;
}

/** Line of one window over the last days. The host shows the value under the pointer. */
function chart(provider, w, points, days) {
  const now = Date.now();
  const since = now - days * 86_400_000;
  const runs = chartRuns(points, since, now);
  const flat = runs.flat();
  const figure = element('figure', 'limit-chart');
  figure.dataset.key = `chart:${w.windowKey}`;
  figure.append(element('figcaption', '', windowName(w)));
  if (flat.length < 2) {
    figure.append(element('small', 'muted', t('limits.noHistory')));
    return figure;
  }
  const at = (p) => `${(p.x * CHART_W).toFixed(1)} ${(PAD + (1 - p.y) * (CHART_H - PAD * 2)).toFixed(1)}`;
  const lines = runs.map((run) => `M${run.map(at).join('L')}${run.length === 1 ? 'h1' : ''}`).join('');
  const plot = element('div', 'limit-plot');
  plot.dataset.series = `${provider}|${w.windowKey}`;
  const svg = svgNode(`<svg viewBox="0 0 ${CHART_W} ${CHART_H}" preserveAspectRatio="none" class="limit-svg">
    <path class="limit-grid" d="M0 ${PAD}H${CHART_W}M0 ${CHART_H - PAD}H${CHART_W}"/><path class="limit-line" d="${lines}"/></svg>`);
  const values = flat.map((p) => p.left);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', t('limits.chartLabel', {
    window: windowName(w), days, min: Math.min(...values), max: Math.max(...values), last: values[values.length - 1],
  }));
  plot.append(svg, element('span', 'limit-axis is-top', '100 %'), element('span', 'limit-axis is-bottom', '0'));
  figure.append(plot);
  return figure;
}

/** Follow the pointer over the charts of `host`. Set once: the charts are redrawn under it. */
export function bindChartHover(host, readHistory) {
  const tip = element('div', 'limit-tip hidden');
  document.body.append(tip);
  const hide = () => tip.classList.add('hidden');
  host.addEventListener('pointerleave', hide);
  host.addEventListener('scroll', hide, { passive: true });
  host.addEventListener('pointermove', (e) => {
    const plot = e.target.closest?.('.limit-plot');
    const history = readHistory();
    const series = plot && history?.series.find((s) => `${s.provider}|${s.windowKey}` === plot.dataset.series);
    if (!series) { hide(); return; }
    const box = plot.getBoundingClientRect();
    const now = Date.now();
    const points = chartRuns(series.points, now - history.days * 86_400_000, now).flat();
    const x = (e.clientX - box.left) / box.width;
    const near = points.reduce((a, b) => (Math.abs(b.x - x) < Math.abs(a.x - x) ? b : a), points[0]);
    if (!near) { hide(); return; }
    tip.textContent = `${t('limits.left', { pct: `${near.left} %` })} · ${stamp(near.ms)}`;
    tip.classList.remove('hidden');
    const left = box.left + near.x * box.width;
    tip.style.transform = `translate(${Math.round(Math.min(window.innerWidth - tip.offsetWidth - 8, Math.max(8, left - tip.offsetWidth / 2)))}px, ${Math.round(box.top - tip.offsetHeight - 4)}px)`;
  });
}

export function toggle(on, label, onclick, busy = false) {
  const btn = element('button', 'status-switch');
  btn.type = 'button';
  btn.setAttribute('role', 'switch');
  btn.setAttribute('aria-checked', String(on));
  btn.disabled = busy;
  btn.append(element('span', 'status-switch-track'), element('span', '', label));
  btn.onclick = onclick;
  return btn;
}

export function action(label, onclick, busy = false) {
  const btn = element('button', 'radar-chip', label);
  btn.type = 'button';
  btn.disabled = busy;
  btn.onclick = onclick;
  return btn;
}

function pluginBox(plugin, ctx) {
  const { state, blockedByToken, lastReadingMs } = plugin;
  if (state === 'unknown') return null;
  const box = element('div', 'limit-plugin');
  box.dataset.key = 'plugin';
  const say = (text) => box.append(element('span', '', text));
  if (blockedByToken && state === 'installed') say(t('limits.plugin.blocked'));
  else if (state === 'installed') {
    if (lastReadingMs) return null;
    say(t('limits.plugin.waiting'));
  } else say(t(`limits.plugin.${state}`));
  if (state === 'not_installed') box.append(action(t('limits.plugin.install'), ctx.onInstall, ctx.busy));
  if (state === 'outdated') box.append(action(t('limits.plugin.update'), ctx.onInstall, ctx.busy));
  return box;
}

/** Evolution of each window and local tokens. */
function moreOf(p, ctx) {
  const more = element('div', 'limit-more');
  more.dataset.key = 'more';
  const series = (w) => ctx.history?.series.find((s) => s.provider === p.provider && s.windowKey === w.windowKey)?.points || [];
  if (p.windows.length) {
    const range = element('div', 'limit-range');
    range.setAttribute('role', 'group');
    range.setAttribute('aria-label', t('limits.period'));
    for (const days of [7, 30]) {
      const btn = action(t('limits.days', { n: days }), () => ctx.onDays(days));
      btn.setAttribute('aria-pressed', String(ctx.days === days));
      range.append(btn);
    }
    const charts = element('div', 'limit-charts');
    charts.append(...p.windows.map((w) => chart(p.provider, w, series(w), ctx.days)));
    more.append(range, charts);
  }
  more.append(element('small', 'muted', t('limits.tokens', { h5: fmtTokens(p.tokens5h), d7: fmtTokens(p.tokens7d) })));
  return more;
}

/** Everything about one provider. It takes the place of the cards, so nothing is pushed down. */
function providerBlock(p, ctx) {
  const block = element('div', 'limit-provider');
  block.dataset.key = `lim:${p.provider}`;
  const head = element('div', 'limit-provider-head');
  const live = p.windows.filter((w) => !w.expired);
  const back = element('button', 'usage-back');
  back.type = 'button';
  back.title = t('limits.back');
  back.setAttribute('aria-label', back.title);
  back.append(icon('chevron-left'));
  back.onclick = () => ctx.onSelect('');
  head.append(back, providerLogo(p.provider), element('strong', '', providerMeta(p.provider).label));
  if (live.length) {
    const estimated = live.some((w) => w.estimated);
    const badge = element('span', `limit-badge${estimated ? ' is-estimated' : ''}`, t(estimated ? 'limits.estimated' : 'limits.official'));
    badge.title = t(`limits.source.${live[0].source}`);
    head.append(badge, element('small', 'muted limit-age', agoText(Math.max(...live.map((w) => w.observedAtMs)))));
  }
  block.append(head, ...p.windows.map((w) => windowRow(p.provider, w)));
  const legend = markLegend(p.windows);
  if (legend) block.append(legend);
  if (!p.windows.length) block.append(element('small', 'muted', t('limits.noData')));
  if (live.some((w) => w.estimated)) block.append(element('small', 'muted', t('limits.estimateHint')));
  if (p.probe?.enabled && p.probe.error) {
    const warn = element('small', 'limit-foot tone-warn');
    warn.append(actionIcon('alert'), element('span', '', t(`limits.error.${p.probe.error}`)));
    block.append(warn);
  }
  block.append(moreOf(p, ctx));
  return block;
}

/** Nodes of the card. `ctx`: `report, history, days, busy, mode, selected` and the actions. */
export function limitNodes(ctx) {
  const { report, failed } = ctx;
  if (!report) return [element('p', 'muted', failed ? t('limits.failed') : t('common.loading'))];
  const { shown, silent } = splitProviders(report);
  const out = [];
  if (failed) out.push(element('p', 'muted', t('limits.failed')));
  const open = shown.find((p) => p.provider === ctx.selected);
  if (open) return [...out, providerBlock(open, ctx)];
  if (shown.length) {
    const list = element('div', 'usage-tiles');
    list.dataset.key = 'tiles';
    list.append(...shown.map((p) => usageTile(p, ctx.mode, ctx.onSelect)));
    out.push(list);
    const legend = ctx.mode === 'bars' && markLegend(shown.flatMap((p) => {
      const { short, long } = windowPair(p.windows);
      return [short, long].filter(Boolean);
    }));
    if (legend) out.push(legend);
  }
  const box = pluginBox(report.claudePlugin, ctx);
  if (box) out.push(box);
  if (silent.length) {
    const names = silent.map((p) => (p.tokens7d
      ? `${providerMeta(p.provider).label} (${t('limits.weekTokens', { n: fmtTokens(p.tokens7d) })})`
      : providerMeta(p.provider).label)).join(', ');
    out.push(element('small', 'muted', t('limits.noneFor', { names })));
  }
  return out;
}
