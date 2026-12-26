/**
 * Pure locale-aware formatting helpers.
 * Uses `Intl.NumberFormat` and `Intl.DateTimeFormat` bound to the active i18n locale,
 * with unified compact suffixes (`k` / `M` / `B`) so metrics never mix `M` and `mil M`.
 */
import { getActiveLocale, t } from './i18n.js';

export const ROLE_NAMES = {
  planner: 'PLANIFICACIÓN',
  critic: 'CRÍTICA',
  reconciler: 'CONSENSO',
  implementer: 'IMPLEMENTACIÓN',
  reviewer: 'REVISIÓN',
  security: 'SEGURIDAD',
  auditor: 'AUDITORÍA',
  unit_tests: 'PRUEBAS UNITARIAS',
  debugger: 'DEBUGGER',  // agent-lint-ignore code-no-debugger: name of a role, not a statement
};

const nfCache = new Map();

function numberFormatter(locale, opts) {
  const key = `${locale}|${opts.minimumFractionDigits ?? ''}|${opts.maximumFractionDigits ?? ''}`;
  let fmt = nfCache.get(key);
  if (!fmt) {
    fmt = new Intl.NumberFormat(locale, opts);
    nfCache.set(key, fmt);
  }
  return fmt;
}

export function fmtNumber(value, maxDecimals = 0, locale = getActiveLocale()) {
  const n = Number(value) || 0;
  return numberFormatter(locale, { maximumFractionDigits: maxDecimals }).format(n);
}

export function time(value, locale = getActiveLocale()) {
  if (!value) return '';
  return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(new Date(value));
}

export function duration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m ${String(seconds).padStart(2, '0')}s`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  return `${seconds}s`;
}

/** Real elapsed time of spans that may overlap: first start to last end. */
export function spanMs(spans) {
  let start = Infinity;
  let end = -Infinity;
  for (const span of spans || []) {
    if (!Number.isFinite(span?.from) || !Number.isFinite(span?.to)) continue;
    if (span.from < start) start = span.from;
    if (span.to > end) end = span.to;
  }
  return start === Infinity ? 0 : Math.max(0, end - start);
}

/** Wall-clock time covered by agent turns, counting overlapping turns once. */
export function wallClockMs(messages) {
  return spanMs((messages || [])
    .filter((message) => message?.role === 'agent' && !message.streaming && !message.outcome && message.timestamp && Number.isFinite(message.usage?.durationMs))
    .map((message) => {
      const to = Date.parse(message.timestamp);
      return { from: to - message.usage.durationMs, to };
    }));
}

/** Wall-clock span of stage results: first stage start to last stage end. */
export function resultsWallClockMs(results, now = Date.now()) {
  return spanMs((results || [])
    .filter((result) => result?.startedAt)
    .map((result) => ({
      from: Date.parse(result.startedAt),
      to: result.endedAt ? Date.parse(result.endedAt) : now,
    })));
}

export function stamp(value, locale = getActiveLocale()) {
  if (!value) return '';
  const date = new Date(value);
  const sameDay = date.toDateString() === new Date().toDateString();
  const clock = new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(date);
  if (sameDay) return clock;
  const day = new Intl.DateTimeFormat(locale, { day: '2-digit', month: '2-digit' }).format(date);
  return `${day} ${clock}`;
}

export function fullDate(value, locale = getActiveLocale()) {
  if (!value) return '';
  return new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
    timeStyle: 'medium',
  }).format(new Date(value));
}

/**
 * Unified compact token formatter (`D-3`):
 * Uses universal engineering suffixes (`k`, `M`, `B`) with locale-aware decimal separators.
 * Never produces mixed forms like `19.13M` alongside `1.06 mil M`.
 */
export function fmtTokens(value, locale = getActiveLocale()) {
  const n = Number(value) || 0;
  const abs = Math.abs(n);
  const f2 = numberFormatter(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const f1 = numberFormatter(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const f0 = numberFormatter(locale, { maximumFractionDigits: 0 });
  if (abs >= 1_000_000_000) return `${f2.format(n / 1_000_000_000)}B`;
  if (abs >= 1_000_000) return `${f2.format(n / 1_000_000)}M`;
  if (abs >= 10_000) return `${f1.format(n / 1_000)}k`;
  if (abs >= 1_000) return `${f2.format(n / 1_000)}k`;
  return f0.format(n);
}

export function fmtCost(value, locale = getActiveLocale()) {
  const n = Number(value) || 0;
  if (n <= 0) return '—';
  const digits = n < 0.01 ? 4 : 3;
  return `$${numberFormatter(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(n)}`;
}

export function fmtCostCompact(value, locale = getActiveLocale()) {
  const n = Number(value) || 0;
  if (n <= 0) return '—';
  const digits = n < 0.01 ? 4 : n < 10 ? 3 : 2;
  return `$${numberFormatter(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(n)}`;
}

export function fmtPercent(value, locale = getActiveLocale()) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  const n = Number(value);
  const digits = n >= 10 || n === 0 ? 0 : 1;
  return `${numberFormatter(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(n)}%`;
}

export function fmtDurationCompact(ms) {
  const n = Math.max(0, Math.round(Number(ms) || 0));
  if (n === 0) return '0s';
  if (n < 1000) return `${n}ms`;
  const s = Math.floor(n / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

const cap = (word) => word.charAt(0).toUpperCase() + word.slice(1);

/** Short human name of a model id: `claude-opus-5-6` is `Opus 5.6`. Unknown ids stay as they are. */
export function modelLabel(id) {
  const raw = String(id || '').trim();
  if (!raw || raw.startsWith('<')) return '';
  const name = raw.split('/').pop().replace(/\[[^\]]*\]$/, '').replace(/-(20\d{6}|latest)$/, '');
  const claude = name.match(/claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?!\d)/i);
  if (claude) return `${cap(claude[1])} ${[claude[2], claude[3]].filter(Boolean).join('.')}`;
  const older = name.match(/claude-(\d+)(?:-(\d{1,2}))?-(opus|sonnet|haiku)/i);
  if (older) return `${cap(older[3])} ${[older[1], older[2]].filter(Boolean).join('.')}`;
  const gpt = name.match(/^gpt-([^-]+)(.*)$/i);
  if (gpt) return `GPT-${gpt[1]}${gpt[2].split('-').map(cap).join(' ')}`;
  if (/^gemini-/i.test(name)) return name.split('-').map(cap).join(' ');
  return name;
}

/** Tag with the model of an agent, the same wherever an agent is shown; nothing when unknown. */
export function modelChip(id) {
  const label = modelLabel(id);
  if (!label) return '';
  const chip = document.createElement('span');
  chip.className = 'model-chip';
  chip.textContent = label;
  chip.title = String(id);
  return chip;
}

export function workspaceLabel(value) {
  const parts = String(value || '').replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts.at(-1) || value || t('orchestrator.chooseProject', null, 'Choose project');
}

export function statusClass(status) {
  if (['completed', 'ready', 'approved', 'SAFE'].includes(status)) return 'safe';
  if (['awaiting_approval', 'pending', 'REQUIRES APPROVAL'].includes(status)) return 'approval';
  if (['bypassed', 'disabled', 'interrupted', 'off'].includes(status)) return 'bypassed';
  if (['failed', 'blocked', 'declined'].includes(status)) return 'failed';
  if (['running', 'queued'].includes(status)) return 'running';
  return '';
}

export function displayStatus(status) {
  if (!status) return '—';
  return t(`status.task.${status}`, null, String(status).toUpperCase());
}

export function roleName(role) {
  if (!role) return '';
  return t(`orchestrator.roles.${role}`, null, String(role).toUpperCase());
}

/** Human label for a correction/replan loop kind. */
export function loopKindName(kind) {
  return kind === 'replan'
    ? t('orchestrator.loop.replan', null, 'REPLANNING')
    : t('orchestrator.loop.correction', null, 'CORRECTION');
}

/** Short badge text for a review stage with N loop rounds, e.g. "↺ 2". */
export function loopBadgeText(rounds) {
  const n = Number(rounds) || 0;
  return n > 0 ? `↺ ${n}` : '';
}

/** Describe an active correction loop for tooltips and aria labels. */
export function activeLoopDescription(loop) {
  if (!loop) return '';
  const kind = loop.kind === 'replan'
    ? t('orchestrator.loop.replanTitle', null, 'Replanning')
    : t('orchestrator.loop.correctionTitle', null, 'Correction');
  return t('orchestrator.loop.activeDesc', {
    kind,
    round: loop.round,
    max: loop.max,
    fixer: loop.fixerStageId || loop.fixerStage || '',
    reviewer: loop.reviewStageId || loop.reviewStage || '',
    count: loop.findingsCount ?? loop.findings ?? 0,
  }, `${kind} ${loop.round}/${loop.max}`);
}
