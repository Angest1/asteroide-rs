/**
 * Pure formatting helpers. No app state, no DOM access beyond trivial string/number work.
 * Kept separate so both the shell and the render layers can format without pulling in orchestration.
 */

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

export function time(value) { return value ? new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''; }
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

/**
 * Wall-clock time covered by agent turns, counting overlapping turns (parallel stages) once.
 * A finished turn ends at `timestamp` and lasts `usage.durationMs`, so its start is the difference.
 */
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
export function stamp(value) {
  if (!value) return '';
  const date = new Date(value);
  const sameDay = date.toDateString() === new Date().toDateString();
  const clock = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return sameDay ? clock : `${date.toLocaleDateString([], { day: '2-digit', month: '2-digit' })} ${clock}`;
}
export function fullDate(value) { return value ? new Date(value).toLocaleString() : ''; }
export function fmtTokens(value) {
  const n = Number(value) || 0;
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)} mil M`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1000).toFixed(1)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(2)}k`;
  return String(n);
}
export function fmtCost(value) { return value > 0 ? `$${value < 0.01 ? value.toFixed(4) : value.toFixed(3)}` : '—'; }
export function fmtCostCompact(value) {
  const n = Number(value) || 0;
  if (n <= 0) return '—';
  if (n < 0.01) return `$${n.toFixed(4)}`;
  if (n < 10) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(2)}`;
}
export function fmtPercent(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  const n = Number(value);
  return `${n >= 10 || n === 0 ? n.toFixed(0) : n.toFixed(1)}%`;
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
export function workspaceLabel(value) {
  const parts = String(value || '').replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts.at(-1) || value || 'Elegir proyecto';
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
  return ({
    completed: 'COMPLETADA', running: 'TRABAJANDO', queued: 'EN COLA', awaiting_approval: 'REQUIERE APROBACIÓN',
    pending: 'PENDIENTE', approved: 'APROBADA', declined: 'DENEGADA', bypassed: 'OMITIDA', ready: 'LISTA', off: 'DESACTIVADA',
    blocked: 'BLOQUEADA', failed: 'FALLÓ', interrupted: 'INTERRUMPIDA',
  })[status] || String(status || '—').toUpperCase();
}
export function roleName(role) { return ROLE_NAMES[role] || String(role).toUpperCase(); }

/** Human label for a correction/replan loop kind. */
export function loopKindName(kind) { return kind === 'replan' ? 'REPLANIFICACIÓN' : 'CORRECCIÓN'; }

/** Short badge text for a review stage with N loop rounds, e.g. "↺ 2". */
export function loopBadgeText(rounds) {
  const n = Number(rounds) || 0;
  return n > 0 ? `↺ ${n}` : '';
}

/** Describe an active correction loop for tooltips and aria labels. */
export function activeLoopDescription(loop) {
  if (!loop) return '';
  const kind = loop.kind === 'replan' ? 'Replanificación' : 'Corrección';
  return `${kind} ${loop.round}/${loop.max}: ${loop.fixerStageId || loop.fixerStage || ''} → ${loop.reviewStageId || loop.reviewStage || ''} (${loop.findingsCount ?? loop.findings ?? 0} hallazgos)`;
}
