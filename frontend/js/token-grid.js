/**
 * Grid of tokens used per day, shared by the metrics panel and the radar.
 * The cells are built once and patched, so a day that grows lights up instead of repainting all.
 */
import { fmtTokens } from './format.js';

const pad = (value) => String(value).padStart(2, '0');

export function dayKey(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function heatLevel(value, max) {
  const ratio = max > 0 ? value / max : 0;
  if (ratio > 0.66) return 4;
  if (ratio > 0.33) return 3;
  if (ratio > 0.1) return 2;
  return 1;
}

/** Draws `weeks` columns ending today into `grid` and returns the totals of the range. */
export function paintTokenGrid(grid, byDay = {}, weeks = 20) {
  const end = new Date();
  end.setHours(0, 0, 0, 0);
  // Built from local date parts: adding hours across a DST change would skip a day.
  const start = new Date(end.getFullYear(), end.getMonth(), end.getDate() - (end.getDay() + (weeks - 1) * 7));
  const max = Math.max(1, ...Object.values(byDay));
  const first = grid.childElementCount !== weeks * 7;
  if (first) grid.replaceChildren(...Array.from({ length: weeks * 7 }, () => document.createElement('span')));
  let total = 0;
  let activeDays = 0;
  [...grid.children].forEach((cell, index) => {
    const date = new Date(start.getFullYear(), start.getMonth(), start.getDate() + index);
    const inRange = date <= end;
    const key = dayKey(date);
    const value = inRange ? byDay[key] ?? 0 : 0;
    total += value;
    if (value > 0) activeDays += 1;
    const className = `heatmap-cell${value > 0 ? ` lvl-${heatLevel(value, max)}` : ''}${key === dayKey(end) ? ' is-today' : ''}`;
    cell.title = inRange ? `${key} · ${value > 0 ? fmtTokens(value) : 'sin uso'}` : `${key} · futuro`;
    const changed = !first && cell.dataset.value !== String(value);
    cell.dataset.value = String(value);
    if (first) {
      // The grid fills column by column when it appears.
      cell.style.animationDelay = `${Math.floor(index / 7) * 18}ms`;
      cell.className = `${className} is-born`;
    } else if (changed) {
      cell.className = className;
      void cell.offsetWidth;
      cell.classList.add('is-bumped');
    } else if (!cell.className.startsWith(className)) {
      cell.className = className;
    }
  });
  return { total, activeDays };
}
