/** Terminal panel (SRP: harness process cards only). */
import { S } from './state.js';
import { api } from './api.js';
import { renderObservabilityTimeline } from './changes-view.js';
import { scrollObservabilityTo } from './chat-view.js';
import { $, button, element, icon } from './dom.js';
import { time } from './format.js';

export function normalizeTerminalProcess(proc) {
  if (!proc) return proc;
  const processId = proc.processId || proc.id;
  return {
    ...proc,
    id: proc.id || processId,
    processId,
  };
}

export function updateTerminalsBadge(count) {
  const badge = $('#terminals-tab-count');
  if (!badge) return;
  const num = Number(count) || 0;
  badge.textContent = num > 99 ? '99+' : String(num);
  badge.classList.toggle('hidden', num <= 0);
}

export function terminalId(proc) { return proc.processId || proc.id; }

export function renderTerminalsView() {
  const terminals = S.taskTerminals || [];
  updateTerminalsBadge(terminals.length);
  renderTerminalsInto('#terminals-list', '#terminals-empty', '#terminals-count-pill', terminals);
  renderObservabilityTimeline();
}

export function renderTerminalsInto(listSelector, emptySelector, pillSelector, terminals) {
  const list = $(listSelector);
  if (!list) return;
  const empty = $(emptySelector);
  const countPill = $(pillSelector);

  if (!terminals.length) {
    list.replaceChildren();
    empty?.classList.remove('hidden');
    if (countPill) countPill.textContent = '—';
    return;
  }

  empty?.classList.add('hidden');
  if (countPill) {
    const running = terminals.filter((t) => t.status === 'running').length;
    countPill.textContent = `${terminals.length} proc.${running ? ` · ${running} activo${running === 1 ? '' : 's'}` : ''}`;
  }

  list.classList.remove('hidden');
  // Reuse the existing cards so a running command keeps its expanded state and scroll position.
  const existing = new Map([...list.querySelectorAll(':scope > .terminal-item')].map((item) => [item.dataset.terminal, item]));
  const seen = new Set();
  let previous = null;
  for (const proc of [...terminals].reverse()) {
    const id = terminalId(proc);
    seen.add(id);
    let card = existing.get(id);
    if (!card) card = createTerminalItem(proc);
    else updateTerminalItem(card, proc);
    if (previous) {
      if (previous.nextSibling !== card) previous.after(card);
    } else if (list.firstElementChild !== card) {
      list.prepend(card);
    }
    previous = card;
  }
  for (const [id, card] of existing) if (!seen.has(id)) card.remove();
}

export function terminalMetaLeft(proc) {
  const metaLeft = element('div', 'terminal-meta-left');
  if (proc.startedAt) metaLeft.append(element('span', 'terminal-time', time(proc.startedAt)));
  if (proc.agentId) metaLeft.append(element('span', 'meta-sep', '·'), element('span', 'terminal-agent', S.AGENT_SHORT[proc.agentId] || proc.agentId));
  if (proc.exitCode !== undefined && proc.exitCode !== null) metaLeft.append(element('span', 'meta-sep', '·'), element('span', 'terminal-exit-code', `exit: ${proc.exitCode}`));
  return metaLeft;
}

export function terminalStatusTag(proc) {
  return element('span', `terminal-status-tag terminal-status-${proc.status}`, (proc.status || 'unknown').toUpperCase());
}

/** The command's bottom row: time/agent/exit on the left, copy button + status tag on the right. */

export function terminalMetaRow(proc) {
  const meta = element('div', 'terminal-item-meta');
  const actions = element('div', 'terminal-meta-actions');
  const copyBtn = button([icon('copy'), ' Copiar'], 'copy-terminal', 'small-button terminal-copy-button', { terminal: terminalId(proc) });
  copyBtn.title = 'Copiar salida de la terminal';
  actions.append(copyBtn, terminalStatusTag(proc));
  meta.append(terminalMetaLeft(proc), actions);
  return meta;
}

function noOutputText(proc) {
  return proc.status === 'running' ? 'Ejecutando…' : '(el harness no devolvió salida para este comando)';
}

export function updateTerminalScreen(card, proc) {
  const screen = card.querySelector('.terminal-screen');
  if (!screen) return;
  const atBottom = screen.scrollHeight - screen.scrollTop - screen.clientHeight < 40;
  const text = proc.output || noOutputText(proc);
  if (screen.textContent !== text) screen.textContent = text;
  if (atBottom || proc.status === 'running') screen.scrollTop = screen.scrollHeight;
}

export function createTerminalItem(proc) {
  const id = terminalId(proc);
  const details = element('details', 'terminal-item');
  details.dataset.terminal = id;
  if (S.openTerminals.has(id) || proc.status === 'running') {
    // Mark the automatic open so the toggle listener does not treat it as a user pin.
    details.dataset.programmatic = '1';
    details.open = true;
  }

  const summary = element('summary', 'terminal-item-summary');
  const top = element('div', 'terminal-item-top');
  const cmd = element('code', 'terminal-cmd-tag', proc.command || '(comando desconocido)');
  cmd.title = proc.command || '';
  top.append(cmd, icon('chevron-down', 'terminal-item-chevron'));
  summary.append(top, terminalMetaRow(proc));

  const body = element('div', 'terminal-item-body');
  const screen = element('div', 'terminal-screen');
  screen.setAttribute('role', 'log');
  screen.textContent = proc.output || noOutputText(proc);
  body.append(screen);

  details.append(summary, body);
  details.addEventListener('toggle', () => {
    if (details.dataset.programmatic) { delete details.dataset.programmatic; return; }
    if (details.open) S.openTerminals.add(id); else S.openTerminals.delete(id);
  });
  return details;
}

export function updateTerminalItem(card, proc) {
  const id = terminalId(proc);
  const wantOpen = S.openTerminals.has(id) || proc.status === 'running';
  if (card.open !== wantOpen) { card.dataset.programmatic = '1'; card.open = wantOpen; }

  const cmd = card.querySelector('.terminal-cmd-tag');
  const command = proc.command || '(comando desconocido)';
  if (cmd && cmd.textContent !== command) {
    cmd.textContent = command;
    cmd.title = proc.command || '';
  }
  const meta = card.querySelector('.terminal-item-meta');
  if (meta) meta.replaceWith(terminalMetaRow(proc));
  updateTerminalScreen(card, proc);
}

/** Live output updates every card for the process in place so streaming never rebuilds the whole list. */

export function updateTerminalOutput(proc) {
  const id = terminalId(proc);
  let found = false;
  for (const card of document.querySelectorAll('.terminal-item')) {
    if (card.dataset.terminal === id) { updateTerminalScreen(card, proc); found = true; }
  }
  if (!found) renderTerminalsView();
}

export async function loadTaskTerminals(taskId, force = false) {
  if (!taskId) return;
  try {
    const result = await api(`/api/tasks/${encodeURIComponent(taskId)}/terminals`);
    const rawList = result.terminals || result.processes || [];
    S.taskTerminals = rawList.map(normalizeTerminalProcess);
    S.terminalsLoaded = true;
    renderTerminalsView();
  } catch (error) {
    console.debug('Failed to load task terminals:', error);
  }
}

export async function showTerminals(force = false) {
  if (S.selectedTaskId && (!S.terminalsLoaded || force)) {
    await loadTaskTerminals(S.selectedTaskId, force);
  } else {
    renderTerminalsView();
  }
}

export function upsertTerminal(proc) {
  const id = proc.processId || proc.id;
  const existingIndex = S.taskTerminals.findIndex((t) => (t.processId || t.id) === id);
  if (existingIndex >= 0) {
    S.taskTerminals[existingIndex] = { ...S.taskTerminals[existingIndex], ...proc };
  } else {
    S.taskTerminals.push(proc);
  }
}

export function terminalCardElement(id) {
  for (const card of document.querySelectorAll('.terminal-item')) {
    const pane = card.closest('.drawer-pane');
    if (pane && pane.classList.contains('hidden')) continue;
    if (card.dataset.terminal === id) return card;
  }
  return null;
}

export function onTerminalEvent(eventData) {
  if (!S.selectedTask || eventData.taskId !== S.selectedTask.id) return;
  S.lastEventAt = Date.now();
  if ((eventData.type === 'terminal' || eventData.type === 'start') && eventData.process) {
    const proc = normalizeTerminalProcess(eventData.process);
    upsertTerminal(proc);
    renderTerminalsView();
    scrollObservabilityTo(terminalCardElement(terminalId(proc)));
    return;
  }
  if (eventData.type === 'output') {
    const pid = eventData.processId || eventData.id;
    const found = S.taskTerminals.find((t) => (t.processId || t.id) === pid);
    if (found) {
      found.output = (found.output || '') + (eventData.chunk || '');
      if (found.output.length > 300_000) {
        found.output = found.output.slice(-250_000);
      }
      updateTerminalOutput(found);
      scrollObservabilityTo(terminalCardElement(terminalId(found)));
    }
    return;
  }
  if (eventData.type === 'finish') {
    const pid = eventData.processId || eventData.id;
    const found = S.taskTerminals.find((t) => (t.processId || t.id) === pid);
    if (found) {
      found.status = eventData.status;
      found.exitCode = eventData.exitCode;
      found.completedAt = eventData.completedAt || eventData.endedAt;
      // A finished command collapses on its own; a running one stays open until it ends.
      S.openTerminals.delete(pid);
    }
  }
  renderTerminalsView();
}
