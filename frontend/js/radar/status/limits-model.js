/** Rules of the usage limits that need no page: names, tones and what goes first. */
import { duration, fmtNumber } from '../../format.js';
import { t } from '../../i18n.js';

const WARN_AT = 75;
const FULL_AT = 90;
/** An estimate that can be further off than this is shown as a range. */
const RANGE_MARGIN = 25;

/** `ok`, `warn` or `full`: always shown with an icon and words, never with the colour alone. */
export function limitTone(pct) {
  if (pct >= FULL_AT) return 'full';
  return pct >= WARN_AT ? 'warn' : 'ok';
}

export function windowName(w) {
  const minutes = w.windowMinutes || 0;
  let name = w.windowKey;
  if (w.windowKey === 'premium_interactions') name = t('limits.window.premium');
  else if (minutes === 300) name = t('limits.window.fiveHours');
  else if (minutes === 10_080) name = t('limits.window.week');
  else if (minutes >= 40_000) name = t('limits.window.month');
  else if (minutes) name = shortSpan(minutes * 60_000);
  return w.group ? `${w.group} · ${name}` : name;
}

/** The two largest units of a span: seconds only matter in the last minute. */
export function shortSpan(ms) {
  const parts = duration(Math.max(0, ms)).split(' ');
  return (parts.length > 1 ? parts.filter((p) => !p.endsWith('s') && !/^0/.test(p)).slice(0, 2) : parts).join(' ');
}

/** One unit, for places with little room: `3d`, `6h`. The detail has the exact span. */
export function roundSpan(ms) {
  const unit = [86_400_000, 3_600_000].find((u) => ms >= 2 * u) || 60_000;
  return shortSpan(Math.max(1, Math.round(ms / unit)) * unit);
}

/**
 * What is left, from 100 to 0: the screen only shows this (`D-059`). The readings, the tones and
 * the order keep counting what was used. Something left is never shown as nothing.
 */
export function leftPct(usedPct) {
  const left = Math.min(100, Math.max(0, 100 - usedPct));
  return left > 0 ? Math.max(1, Math.round(left)) : 0;
}

/** Share of the window still ahead: with less left than this, it is being spent too fast. */
export const timeLeft = (w) => (w.elapsedShare == null ? null : 1 - w.elapsedShare);

/** What the mark of a bar says: the time left, and if the usage left will be enough for it. */
export function paceText(w) {
  const time = timeLeft(w);
  if (time === null || w.expired) return '';
  const pct = Math.round(time * 100);
  return t(leftPct(w.usedPct) < pct ? 'limits.paceFast' : 'limits.paceOk', { left: pctText(w), time: pct });
}

export function pctText(w) {
  const pct = leftPct(w.usedPct);
  if (!w.estimated) return `${fmtNumber(pct)} %`;
  const margin = Math.round(w.marginPct || 0);
  if (margin > RANGE_MARGIN) {
    return t('limits.range', { min: Math.max(0, pct - margin), max: Math.min(100, pct + margin) });
  }
  return margin ? `≈ ${pct} % ± ${margin}` : `≈ ${pct} %`;
}

/** The percentage with its word, «queda 63 %», in three parts: before, figure and after. */
export function leftParts(w) {
  const [before, after = ''] = t('limits.left', { pct: '|' }).split('|');
  return [before, pctText(w), after];
}

/** The current window that is closest to its limit. */
export function tightest(report) {
  let best = null;
  for (const p of report?.providers || []) {
    for (const w of p.windows) {
      if (!w.expired && (!best || w.usedPct > best.window.usedPct)) best = { provider: p.provider, window: w };
    }
  }
  return best;
}

/** The two windows of a provider to show side by side, from the family closest to its limit. One that restarted stays, without a figure. */
export function windowPair(windows) {
  const fullest = (list) => list.reduce((a, b) => (!a || b.usedPct > a.usedPct ? b : a), null);
  const pick = (list) => fullest(list.filter((w) => !w.expired)) || fullest(list);
  const top = fullest(windows.filter((w) => !w.expired));
  const group = (top || windows[0])?.group || '';
  const family = windows.filter((w) => (w.group || '') === group);
  const isShort = (w) => w.windowMinutes > 0 && w.windowMinutes < 1440;
  return { top, short: pick(family.filter(isShort)), long: pick(family.filter((w) => !isShort(w))) };
}

/** Name of a window where only a few letters fit: `5h`, `7d`, `30d`. A plan without a span is a monthly one. */
export function spanTag(w) {
  const minutes = w.windowMinutes || 0;
  if (!minutes) return '30d';
  return minutes >= 1440 ? `${Math.round(minutes / 1440)}d` : `${Math.max(1, Math.round(minutes / 60))}h`;
}

/** Narrowest room of a provider in the card over the canvas: its logo, a bar that can be read and its figure. */
const STRIP_CELL_PX = 112;

/** Columns of that card: one row while they fit, then even rows instead of one left alone. */
export function stripColumns(width, count) {
  if (!count) return 1;
  const fit = Math.max(1, Math.min(count, Math.floor(width / STRIP_CELL_PX)));
  return Math.ceil(count / Math.ceil(count / fit));
}

/** What needs attention goes first; providers with nothing to show are only named. */
export function splitProviders(report) {
  const urgency = (p) => Math.max(-1, ...p.windows.filter((w) => !w.expired).map((w) => w.usedPct));
  const hasNews = (p) => p.windows.length > 0 || Boolean(p.probe?.enabled && p.probe.error);
  return {
    shown: report.providers.filter(hasNews).sort((a, b) => urgency(b) - urgency(a)),
    silent: report.providers.filter((p) => !hasNews(p)),
  };
}

export function forecastText(w) {
  const f = w.forecast;
  if (!f) return '';
  if (f.kind === 'full') return t('limits.full');
  if (f.kind === 'lastsUntilReset') return t('limits.lasts');
  return t('limits.fillsIn', { time: shortSpan(f.ms) });
}

/** Points of a chart, `x` and `y` from 0 to 1. A gap or a restart of the window breaks the line. */
export function chartRuns(points, since, now) {
  const runs = [];
  let last = null;
  for (const [ms, pct] of points) {
    if (ms < since) continue;
    const left = leftPct(pct);
    const point = { x: Math.min(1, (ms - since) / (now - since)), y: left / 100, ms, left, pct };
    if (!last || pct < last.pct - 1 || ms - last.ms > 36 * 3_600_000) runs.push([]);
    runs[runs.length - 1].push(point);
    last = point;
  }
  return runs;
}
