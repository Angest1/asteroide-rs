/** Read-only Radar terminal processes panel (`D-011`: command, provider, state, duration; never raw stdout). */
import { S } from './state.js';
import { api } from './api.js';
import { $, button, element, icon } from './dom.js';
import { fmtDurationCompact, time } from './format.js';
import { commandTitle } from './command-title.js';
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
  if (S.openTerminals.has(id)) details.open = true;

  const summary = element('summary', 'terminal-item-summary');
  const top = element('div', 'terminal-item-top');
  // Many agents do not say what a command is for: its name then comes from the command itself.
  const purpose = proc.summary?.trim();
  const headline = purpose && purpose !== proc.command?.trim() ? purpose : commandTitle(proc.command);
  const cmd = element('span', 'terminal-cmd-tag', headline);
  cmd.title = headline;
  const tag = element('span', `terminal-status-tag terminal-status-${proc.status || 'completed'}`, tState(proc.status || 'completed'));
  top.append(cmd, tag, icon('chevron-down', 'terminal-item-chevron'));

  const meta = element('div', 'terminal-item-meta');
  const left = element('div', 'terminal-meta-left');
  if (proc.startedAt) left.append(element('span', 'terminal-time', time(proc.startedAt)));
  if (proc.provider) left.append(element('span', 'meta-sep', '·'), element('span', 'terminal-agent', S.PROVIDER_NAMES[proc.provider] || proc.provider));
  if (proc.durationMs) left.append(element('span', 'meta-sep', '·'), element('span', 'terminal-duration', fmtDurationCompact(proc.durationMs)));

  const actions = element('div', 'terminal-meta-actions');
  const copyBtn = button([icon('copy'), ` ${t('common.copy')}`], 'copy-terminal', 'small-button terminal-copy-button');
  copyBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    void copyText(proc.command || headline, e.currentTarget);
  });
  actions.append(copyBtn);
  meta.append(left, actions);
  summary.append(top, meta);
  details.append(summary);

  const body = element('div', 'terminal-item-body');
  const cmdBody = proc.command
    ? `$ ${proc.command}`
    : (proc.status === 'running'
      ? t('terminals.runningNote')
      : t('terminals.completedNote'));
  body.append(element('pre', 'terminal-screen', cmdBody));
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
    pill.textContent = `${procs.length}${running ? ` · ${t('common.liveCount', { count: running })}` : ''}`;
  }
  list.replaceChildren(...procs.map((p) => createTerminalItem(p)));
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
