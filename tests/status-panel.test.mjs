import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, describe, it } from 'node:test';
import { resolve } from 'node:path';

import { registerCatalog, setActiveLocaleSync } from '../frontend/js/i18n.js';
import { chartRuns, forecastText, leftParts, leftPct, limitTone, paceText, pctText, roundSpan, windowPair, shortSpan, spanTag, splitProviders, stripColumns, tightest, timeLeft, windowName } from '../frontend/js/radar/status/limits-model.js';
import { assignTraits } from '../frontend/js/radar/status/agent-traits.js';

const es = JSON.parse(readFileSync(resolve(import.meta.dirname, '../frontend/locales/es.json'), 'utf8'));
const HOUR = 3_600_000;
const win = (over) => ({ windowKey: 'x', usedPct: 10, estimated: false, expired: false, ...over });

describe('usage limits of the status tab', () => {
  before(() => {
    registerCatalog('es', es);
    setActiveLocaleSync('es');
  });

  it('never shows an estimate as an exact figure', () => {
    assert.equal(pctText(win({ usedPct: 37.4 })), '63 %');
    assert.equal(pctText(win({ usedPct: 37.4, estimated: true, marginPct: 4.2 })), '≈ 63 % ± 4');
    assert.equal(pctText(win({ usedPct: 80, estimated: true, marginPct: 30 })), '≈ 0–50 %');
  });

  it('says that the figure is what is left, in both languages', () => {
    const w = win({ usedPct: 37.4 });
    assert.equal(leftParts(w).join(''), 'queda 63 %');
    registerCatalog('en', JSON.parse(readFileSync(resolve(import.meta.dirname, '../frontend/locales/en.json'), 'utf8')));
    setActiveLocaleSync('en');
    try {
      assert.equal(leftParts(w).join(''), '63 % left');
    } finally {
      setActiveLocaleSync('es');
    }
  });

  it('counts down from 100 to 0 and only says 0 when nothing is left', () => {
    assert.deepEqual([0, 0.2, 13, 99.8, 100, 104].map(leftPct), [100, 100, 87, 1, 0, 0]);
    assert.equal(timeLeft(win({ elapsedShare: 0.25 })), 0.75);
    assert.equal(timeLeft(win()), null);
  });

  it('says what the mark means: enough usage for the time left, or not', () => {
    assert.match(paceText(win({ usedPct: 20, elapsedShare: 0.5 })), /80 %.*50 %.*alcanza/);
    assert.match(paceText(win({ usedPct: 80, elapsedShare: 0.5 })), /20 %.*50 %.*demasiado rápido/);
    assert.equal(paceText(win({ usedPct: 80 })), '', 'without a known window there is no mark');
    assert.equal(paceText(win({ elapsedShare: 1, expired: true })), '');
  });

  it('keeps the providers in one row while they fit and then in even rows', () => {
    assert.deepEqual([900, 448, 447, 230, 100].map((w) => stripColumns(w, 4)), [4, 4, 2, 2, 1]);
    assert.equal(stripColumns(300, 3), 2);
    assert.equal(stripColumns(500, 1), 1);
    assert.equal(stripColumns(500, 0), 1);
  });

  it('names a window in a few letters', () => {
    assert.deepEqual([300, 10_080, 43_200, 0].map((windowMinutes) => spanTag({ windowMinutes })), ['5h', '7d', '30d', '30d']);
  });

  it('the closest limit skips windows that already restarted', () => {
    const report = { providers: [
      { provider: 'claude', windows: [win({ usedPct: 100, expired: true })] },
      { provider: 'codex', windows: [win({ usedPct: 16 }), win({ usedPct: 71, windowKey: 'top' })] },
      { provider: 'cursor', windows: [] },
    ] };
    assert.equal(tightest(report).window.windowKey, 'top');
    assert.equal(tightest({ providers: [] }), null);
    assert.equal(tightest(undefined), null);
  });

  it('the two gauges are the long and short window of the family closest to its limit', () => {
    const five = (pct, over) => win({ windowKey: 'h', windowMinutes: 300, usedPct: pct, ...over });
    const week = (pct, over) => win({ windowKey: 'w', windowMinutes: 10_080, usedPct: pct, ...over });
    const seen = (list) => { const { top, long, short } = windowPair(list); return [top, long, short].map((w) => w?.usedPct ?? null); };
    assert.deepEqual(seen([five(32), week(45)]), [45, 45, 32]);
    // Never one gauge of each family.
    assert.deepEqual(seen([five(35, { group: 'Gemini' }), week(87, { group: 'Gemini' }), five(60, { group: 'Claude' }), week(10, { group: 'Claude' })]), [87, 87, 35]);
    // A window that restarted keeps its place.
    assert.deepEqual(seen([five(100, { expired: true }), week(16)]), [16, 16, 100]);
    // A quota without a length is a long one.
    assert.deepEqual(seen([win({ usedPct: 36, windowMinutes: null })]), [36, 36, null]);
    assert.deepEqual(seen([five(100, { expired: true })]), [null, null, 100]);
    assert.deepEqual(seen([]), [null, null, null]);
  });

  it('the most urgent provider goes first and the silent ones are only named', () => {
    const report = { providers: [
      { provider: 'cursor', windows: [] },
      { provider: 'copilot', windows: [win({ usedPct: 99, expired: true })] },
      { provider: 'claude', windows: [win({ usedPct: 45 })] },
      { provider: 'antigravity', windows: [], probe: { enabled: true, error: 'timeout' } },
      { provider: 'opencode', windows: [], probe: { enabled: false, error: 'timeout' } },
      { provider: 'codex', windows: [win({ usedPct: 16 }), win({ usedPct: 100 })] },
    ] };
    const { shown, silent } = splitProviders(report);
    assert.deepEqual(shown.map((p) => p.provider), ['codex', 'claude', 'copilot', 'antigravity']);
    assert.deepEqual(silent.map((p) => p.provider), ['cursor', 'opencode']);
  });

  it('each agent keeps its own accessory, unlike the others of its provider', () => {
    const s = (id, startedAtMs, over) => ({ id, provider: 'claude', startedAtMs, ...over });
    const memory = new Map();
    const many = Array.from({ length: 9 }, (_, i) => s(`s${i}`, i));
    const first = assignTraits(many, memory);
    assert.equal(new Set(first.values()).size, 9);
    const later = assignTraits([s('new', 0), ...many.slice(3)], memory);
    for (const { id } of many.slice(3)) assert.equal(later.get(id), first.get(id));
    assert.ok(!many.slice(3).some(({ id }) => later.get(id) === later.get('new')));
    assert.equal(assignTraits([s('sub', 1, { origin: 'subagent' })], memory).get('sub'), 'helper');
  });

  it('names windows by their length and family', () => {
    assert.equal(windowName(win({ windowMinutes: 300 })), '5 horas');
    assert.equal(windowName(win({ windowMinutes: 10_080, group: 'Gemini' })), 'Gemini · Semana');
    assert.equal(windowName(win({ windowMinutes: 1440 })), '1d');
  });

  it('writes spans with two units and no seconds after the first minute', () => {
    assert.equal(shortSpan(26 * HOUR), '1d 2h');
    assert.equal(shortSpan(HOUR + 5 * 60_000 + 4000), '1h 5m');
    assert.equal(shortSpan(65_000), '1m');
    assert.equal(shortSpan(9_000), '9s');
    assert.equal(shortSpan(-5), '0s');
    assert.deepEqual([65 * HOUR, 5.9 * HOUR, 0.5 * HOUR, 0].map(roundSpan), ['3d', '6h', '30m', '1m']);
  });

  it('says each forecast in words and warns by levels', () => {
    assert.equal(forecastText(win()), '');
    assert.equal(forecastText(win({ forecast: { kind: 'full' } })), 'Límite alcanzado');
    assert.match(forecastText(win({ forecast: { kind: 'fillsIn', ms: 2 * HOUR } })), /2h/);
    assert.deepEqual([74, 75, 90].map(limitTone), ['ok', 'warn', 'full']);
  });

  it('breaks the line of a chart when the window restarts and drops old points', () => {
    const now = 10 * 24 * HOUR;
    const since = now - 7 * 24 * HOUR;
    const at = (h, pct) => [since + h * HOUR, pct];
    const runs = chartRuns([[since - 1, 50], at(0, 10), at(5, 60), at(6, 2), at(7, 9), at(80, 12)], since, now);
    assert.deepEqual(runs.map((run) => run.map((p) => p.pct)), [[10, 60], [2, 9], [12]]);
    assert.equal(runs[0][0].x, 0);
    assert.deepEqual([runs[0][1].left, runs[0][1].y], [40, 0.4]);
  });
});
