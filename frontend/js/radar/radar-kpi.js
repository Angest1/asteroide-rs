/**
 * Radar KPI floating HUD, sparkline, provider filter chips, banners, empty state, and footer.
 * Extracted from radar-view.js to keep every frontend module concise (<400 lines).
 */
import { api } from '../api.js';
import { $, element } from '../dom.js';
import { fmtCostCompact, fmtDurationCompact, fmtPercent, fmtTokens } from '../format.js';
import { t } from '../i18n.js';
import { providerLogo } from '../brand-logos.js';
import { animateNumber } from '../metrics-view.js';
import { paintTokenGrid, dayKey } from '../token-grid.js';
import { createLoop, FPS, readRadarPalette, Tween } from './radar-anim.js';
import { providerMeta } from './radar-graph.js';
import { actionIcon, nodeOps } from './radar-icons.js';
import { fileNodeId, nodeName } from './radar-model.js';
import { flash, morph } from './radar-morph.js';

const TOKEN_WEEKS = 18;

function setText(selector, text) {
  const node = $(selector);
  if (node && node.textContent !== text) {
    node.textContent = text;
    node.title = text;
  }
}

function setKpi(selector, value, formatter = String) {
  const node = $(selector);
  if (!node) return;
  const before = node.dataset.rawVal;
  if (before !== undefined && Number(before) !== value) flash(node.closest('.radar-kpi-card'));
  animateNumber(node, value, formatter);
}

const spark = { buckets: [], tween: new Tween(7) };
let sparkline = null;
let isGraphActive = () => true;

export function setSparklineActiveCheck(fn) {
  isGraphActive = fn;
}

export function startSparkline() { sparkline?.start(); }
export function stopSparkline() { sparkline?.stop(); }

function drawSparkline(buckets) {
  spark.buckets = buckets;
  const canvas = $('#radar-sparkline');
  if (!canvas) return;
  sparkline ??= createLoop((now, dt) => paintSparkline(canvas, dt), () => isGraphActive());
  if (isGraphActive()) sparkline.start();
}

function paintSparkline(canvas, dt) {
  const ctx = canvas.getContext('2d');
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h) return FPS.idle;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const buckets = spark.buckets;
  if (!buckets.length) return FPS.idle;
  const pal = readRadarPalette();
  const accent = pal.accent || '#60a5fa';
  const liveCol = pal.write || '#34d399';
  spark.tween.begin(dt);
  const { max } = spark.tween.to('max', { max: Math.max(1, ...buckets) }, { max: 1 });
  const barW = Math.max(2, (w - (buckets.length - 1) * 2) / buckets.length);

  buckets.forEach((v, idx) => {
    const { h: barH } = spark.tween.to(`b${idx}`, { h: Math.max(2, (v / max) * (h - 2)) }, { h: 2 });
    const x = idx * (barW + 2);
    ctx.fillStyle = idx >= buckets.length - 4 && v > 0 ? liveCol : accent;
    ctx.globalAlpha = v > 0 ? 0.86 : 0.22;
    ctx.fillRect(x, h - barH, barW, barH);
  });
  ctx.globalAlpha = 1;
  spark.tween.end();
  return spark.tween.moving ? FPS.live : FPS.idle;
}

export async function refreshRadarTokens(R) {
  if (document.hidden) return;
  const gap = R.tokensComplete ? 30_000 : 10_000;
  if (Date.now() - (R.tokensAt || 0) < gap) return;
  R.tokensAt = Date.now();
  try {
    const usage = await api('/api/usage');
    const byDay = usage.byDay || {};
    const today = new Date();
    const week = Array.from({ length: 7 }, (_, i) => byDay[dayKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - i))] || 0)
      .reduce((a, b) => a + b, 0);
    setKpi('#kpi-tokens-today', byDay[dayKey(today)] || 0, fmtTokens);
    setText('#kpi-tokens-week', `${fmtTokens(week)} · 7d`);
    const complete = Boolean(usage.progress?.complete);
    R.tokensComplete = complete;
    setText('#kpi-tokens-total', complete
      ? `${fmtTokens(usage.total.totalTokens)} total`
      : `${usage.progress?.sourcesDone || 0}/${usage.progress?.sourcesTotal || '…'}`);
    const grid = $('#kpi-token-grid');
    if (grid) {
      const range = paintTokenGrid(grid, byDay, TOKEN_WEEKS);
      setText('#kpi-token-grid-total', `${fmtTokens(range.total)} · ${range.activeDays}d`);
    }
  } catch { /* snapshot reports lost connection */ }
}

export function renderKpiStrip(snap, R) {
  const s = snap?.stats || {};
  const nodes = snap?.nodes || [];
  const base = (path) => String(path || '').split(/[\\/]/).pop();

  setKpi('#kpi-active-agents', s.activeSessions ?? 0);
  setText('#kpi-total-sessions', t('kpi.agentsOf', { total: s.totalSessions ?? 0 }));
  const byProvider = new Map();
  for (const sess of snap?.sessions || []) {
    if (sess.active) byProvider.set(sess.provider, (byProvider.get(sess.provider) || 0) + 1);
  }
  const logos = $('#kpi-agent-providers');
  if (logos) {
    morph(logos, byProvider.size
      ? [...byProvider].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([provider, count]) => {
        const item = element('span', 'radar-kpi-logo');
        item.dataset.key = provider;
        item.title = `${providerMeta(provider).label}: ${count}`;
        const n = element('span', '', String(count));
        n.dataset.flash = '';
        item.append(providerLogo(provider), n);
        return item;
      })
      : [element('span', 'muted', t('pip.noActiveAgents'))]);
  }

  const running = nodes.filter((n) => n.kind === 'command' && n.running).sort((a, b) => b.lastActivityMs - a.lastActivityMs);
  setKpi('#kpi-running', running.length);
  setText('#kpi-commands', t('kpi.commandsPeriod', { count: s.commandsRun || 0 }));
  setText('#kpi-running-command', running.length ? nodeName(running[0]) : t('kpi.commandsIdle'));

  setKpi('#kpi-files-edited', (s.filesEdited || 0) + (s.filesWritten || 0));
  setText('#kpi-files-read', t('kpi.readsCount', { count: s.filesRead || 0 }));
  const ops = nodeOps(snap?.edges);
  const edited = nodes
    .filter((n) => n.kind === 'file' && (ops.get(n.id)?.has('edit') || ops.get(n.id)?.has('write')))
    .sort((a, b) => b.lastActivityMs - a.lastActivityMs)[0];
  setText('#kpi-last-file', edited ? edited.label : t('kpi.noEdits'));

  setKpi('#kpi-collisions', s.collisionCount || 0);
  $('#kpi-collisions')?.classList.toggle('tone-del', (s.collisionCount || 0) > 0);
  setText('#kpi-collision-file', snap?.collisions?.length ? base(snap.collisions[0].filePath) : t('kpi.noCollisions'));

  setKpi('#kpi-events-min', Math.round((s.eventsPerMinute || 0) * 10), (v) => (v / 10).toFixed(1));
  const buckets = s.activityBuckets || [];
  const peak = buckets.length ? Math.max(...buckets) : 0;
  setText('#kpi-events-peak', peak ? `${peak} max` : '—');
  drawSparkline(buckets);

  setText('#kpi-cache-hit', fmtPercent(s.cacheHitRatePct));
  setText(
    '#kpi-cache-detail',
    s.promptInputTokensWindow > 0
      ? t('kpi.cacheHitDetail', { read: fmtTokens(s.cacheReadTokensWindow || 0), total: fmtTokens(s.promptInputTokensWindow) })
      : t('kpi.cacheHitNone'),
  );
  setText('#kpi-cost', fmtCostCompact(s.totalCostUsd));
  setText(
    '#kpi-cost-detail',
    (s.totalCostUsd || 0) > 0
      ? t('kpi.costBreakdown', { root: fmtCostCompact(s.rootCostUsd), sub: fmtCostCompact(s.subagentCostUsd) })
      : t('kpi.costNone'),
  );

  const waitCount = s.waitingHumanSessions || 0;
  setText('#kpi-waiting-human', fmtDurationCompact(s.waitingHumanTotalMs || 0));
  $('#kpi-waiting-human')?.classList.toggle('tone-exec', waitCount > 0);
  setText('#kpi-waiting-human-detail', waitCount > 0 ? t('kpi.waitingHumanActive', { count: waitCount }) : t('kpi.waitingHumanNone'));

  const waitBanner = $('#radar-waiting-banner');
  if (waitBanner) {
    waitBanner.classList.toggle('hidden', waitCount === 0);
    if (waitCount > 0) waitBanner.textContent = t('graph.waitingBanner', { count: waitCount });
  }

  const failPct = fmtPercent(s.toolFailureRatePct ?? 0);
  setText('#kpi-health', failPct);
  $('#kpi-health')?.classList.toggle('tone-del', (s.toolFailuresTotal || 0) > 0 || (s.permissionDenials || 0) > 0);
  setText('#kpi-health-sub', t('kpi.healthSummary', { denials: s.permissionDenials || 0, compactions: s.compactions || 0 }));
  setText('#kpi-health-detail', t('kpi.healthFailures', { failed: s.toolFailuresTotal || 0, total: s.toolCallsTotal || 0, pct: failPct }));
}

export function renderProviderChips(snap, R, onChange) {
  const host = $('#radar-provider-chips');
  if (!host) return;
  const chip = (key, selected, parts, onPick) => {
    const node = element('button', `radar-chip${selected ? ' selected' : ''}`);
    node.type = 'button';
    node.dataset.key = key;
    node.setAttribute('aria-pressed', String(selected));
    node.append(...parts);
    node.onclick = onPick;
    return node;
  };
  const counter = (value) => {
    const node = element('span', 'radar-chip-count', String(value));
    node.dataset.flash = '';
    return node;
  };

  const chips = [chip('all', R.provider === '', [element('span', '', t('common.all')), counter((snap.sessions || []).length)], () => {
    R.provider = '';
    onChange();
  })];
  for (const src of snap.sources || []) {
    if (!src.detected) continue;
    const shown = R.liveOnly ? (src.activeSessions || 0) : (src.totalSessions || 0);
    const node = chip(src.provider, R.provider === src.provider, [providerLogo(src.provider), element('span', '', src.displayName), counter(shown)], () => {
      R.provider = R.provider === src.provider ? '' : src.provider;
      onChange();
    });
    node.classList.toggle('is-idle', !shown);
    node.title = `${src.displayName}: ${shown}`;
    node.setAttribute('aria-label', node.title);
    chips.push(node);
  }
  morph(host, chips);
}

export function renderCollisionBanner(snap, onInspectNode) {
  const banner = $('#radar-collision-banner');
  if (!banner) return;
  const collisions = snap.collisions || [];
  if (!collisions.length) {
    delete banner.dataset.text;
    banner.classList.add('hidden');
    return;
  }
  banner.classList.remove('hidden');
  const first = collisions[0];
  const message = element('span', 'radar-banner-text');
  message.append(actionIcon('alert'), `${t('graph.collisionBanner', { count: collisions.length })}: ${first.filePath}`);
  if (banner.dataset.text === message.textContent) return;
  banner.dataset.text = message.textContent;
  banner.replaceChildren(message);
  const btn = element('button', 'radar-chip', t('common.open'));
  btn.type = 'button';
  btn.addEventListener('click', () => {
    const id = fileNodeId(first.filePath);
    const node = (snap.nodes || []).find((n) => n.id === id);
    if (node) onInspectNode(node, id);
  });
  banner.append(btn);
}

export function renderEmptyState(snap, R) {
  const overlay = $('#radar-empty-overlay');
  if (!overlay) return;
  const hasAny = (snap.sessions || []).length > 0 || (snap.nodes || []).length > 0;
  const show = !hasAny && R.viewMode !== 'telemetry' && R.viewMode !== 'feed' && R.viewMode !== 'code';
  overlay.classList.toggle('hidden', !show);
  const title = $('#radar-empty-title');
  const desc = $('#radar-empty-desc');
  if (title) title.textContent = t('graph.emptyTitle');
  if (desc) desc.textContent = t('graph.emptyDesc');
  $('#radar-empty-show-history')?.classList.toggle('hidden', !R.liveOnly);
}

export function renderFooterStats(snap) {
  const stats = $('#radar-footer-stats');
  if (!stats) return;
  const active = snap.stats?.activeSessions ?? (snap.sessions || []).filter((s) => s.active).length;
  const files = (snap.nodes || []).filter((n) => n.kind === 'file').length;
  const cmds = (snap.nodes || []).filter((n) => n.kind === 'command').length;
  const text = `${(snap.sessions || []).length} ${t('kpi.agents').toLowerCase()} · ${active} live · ${files} files · ${cmds} cmds`;
  if (stats.textContent !== text) stats.textContent = text;
}
