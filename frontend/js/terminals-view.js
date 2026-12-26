/** Read-only Radar terminal processes panel (`D-011`: command, provider, state, duration; never raw stdout). */
import { S } from './state.js';
import { api } from './api.js';
import { $, button, element, icon } from './dom.js';
import { fmtDurationCompact, time } from './format.js';
import { t, tState } from './i18n.js';
import { copyText, showNotice } from './ui.js';

export function updateTerminalsBadge(count) {
  const badge = $('#terminals-tab-count');
  if (!badge) return;
  const num = Number(count) || 0;
  badge.textContent = num > 99 ? '99+' : String(num);
  badge.classList.toggle('hidden', num <= 0);
}

export function createTerminalItem(proc) {
  const id = proc.processId || proc.id;
  const details = element('details', 'terminal-item');
  details.dataset.terminal = id;
  if (S.openTerminals.has(id) || proc.status === 'running') details.open = true;

  const summary = element('summary', 'terminal-item-head');
  const cmd = element('code', 'terminal-cmd', proc.command || '');
  const tag = element('span', `terminal-status-tag terminal-status-${proc.status || 'completed'}`, tState(proc.status || 'completed'));
  summary.append(icon('chevron-right', 'terminal-chevron'), cmd, tag);
  details.append(summary);

  const body = element('div', 'terminal-item-body');
  const meta = element('div', 'terminal-item-meta');
  const left = element('div', 'terminal-meta-left');
  if (proc.startedAt) left.append(element('span', 'terminal-time', time(proc.startedAt)));
  if (proc.provider) left.append(element('span', 'meta-sep', '·'), element('span', 'terminal-agent', S.PROVIDER_NAMES[proc.provider] || proc.provider));
  if (proc.durationMs) left.append(element('span', 'meta-sep', '·'), element('span', 'terminal-duration', fmtDurationCompact(proc.durationMs)));

  const actions = element('div', 'terminal-meta-actions');
  const copyBtn = button([icon('copy'), ` ${t('common.copy')}`], 'copy-terminal', 'small-button terminal-copy-button');
  copyBtn.addEventListener('click', (e) => void copyText(proc.command || '', e.currentTarget));
  actions.append(copyBtn);
  meta.append(left, actions);
  body.append(meta);

  const info = proc.summary
    ? proc.summary
    : proc.status === 'running'
      ? t('terminals.runningNote', null, 'Comando en ejecución (salida cruda omitida por privacidad D-011).')
      : t('terminals.completedNote', null, 'Comando registrado por telemetría pasiva (sin lectura de stdout).');
  body.append(element('pre', 'terminal-screen', info));
  details.append(body);

  details.addEventListener('toggle', () => {
    if (details.open) S.openTerminals.add(id);
    else S.openTerminals.delete(id);
  });
  return details;
}

export function renderTerminalsView() {
  const list = $('#terminals-list');
  const empty = $('#terminals-empty');
  const pill = $('#terminals-count-pill');
  if (!list) return;
  const procs = S.workspaceTerminals || [];
  updateTerminalsBadge(procs.length);
  if (!procs.length) {
    list.replaceChildren();
    empty?.classList.remove('hidden');
    if (pill) pill.textContent = '—';
    return;
  }
  empty?.classList.add('hidden');
  if (pill) {
    const running = procs.filter((p) => p.status === 'running').length;
    pill.textContent = `${procs.length}${running ? ` · ${running} live` : ''}`;
  }
  list.replaceChildren(...[...procs].reverse().map((p) => createTerminalItem(p)));
}

export async function showTerminals() {
  try {
    const qs = S.selectedSessionId ? `?sessionId=${encodeURIComponent(S.selectedSessionId)}` : '';
    const res = await api(`/api/workspace/terminals${qs}`);
    S.workspaceTerminals = res?.processes || [];
    renderTerminalsView();
  } catch (err) {
    showNotice(err.message, true);
  }
}
