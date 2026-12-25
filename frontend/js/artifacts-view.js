/** Artifacts, events and logs drawer tabs (SRP: read-only inspectors only). */
import { S } from './state.js';
import { api } from './api.js';
import { showNotice } from './ui.js';
import { $, button, element, icon } from './dom.js';
import { displayStatus, statusClass } from './format.js';

export function artifactStageId(task, artifact) {
  const match = /^(?:proposals|reviews|stage-results)\/(.+?)(?:-v\d+)?(?:\.verdict)?\.(?:md|json)$/.exec(artifact);
  if (match) { const id = match[1]; return id.startsWith('cross-') ? id.slice(6) : id; }
  if (artifact === 'consensus.json' || artifact === 'implementation-plan.md') return task?.pipeline.find((stage) => stage.role === 'reconciler')?.id ?? null;
  return null;
}

/** Artifacts a stage produced, in the order the task lists them. */

export function artifactsForStage(task, stageId) {
  if (!task || !stageId) return [];
  // Direct chat and agent interactions have no stage artifacts; answers live in the messages.
  if ((task.mode ?? 'pipeline') !== 'pipeline') return [];
  return (task.artifacts || []).filter((artifact) => artifactStageId(task, artifact) === stageId);
}

export function messageTurn(task, message) {
  if (typeof message?.turn === 'number' && message.turn > 0) return message.turn;
  if (!task?.messages) return 1;
  const msgIndex = task.messages.indexOf(message);
  if (msgIndex === -1) return 1;
  let userTurns = 0;
  for (let i = 0; i <= msgIndex; i += 1) {
    if (task.messages[i].role === 'user') userTurns += 1;
  }
  return Math.max(1, userTurns);
}

export function turnTimeWindow(task, turn) {
  if (!task?.messages?.length) return null;
  const userMessages = task.messages.filter((m) => m.role === 'user');
  const userMsg = userMessages[turn - 1];
  if (!userMsg?.timestamp) return null;
  const start = Date.parse(userMsg.timestamp) || 0;
  const nextUserMsg = userMessages[turn];
  const end = nextUserMsg?.timestamp ? (Date.parse(nextUserMsg.timestamp) || Infinity) : Infinity;
  return { start, end };
}

/**
 * The changed files shown under an agent message.
 * Differentiates files modified in each individual turn, computing turn deltas and
 * attributing changes per-turn so chat interactions do not display all cumulative task files.
 */
export function filesForMessage(task, message) {
  if (!task || message.role !== 'agent') return [];
  const live = S.taskChanges.files || [];
  const turn = messageTurn(task, message);
  const current = task.turn ?? 1;
  const turnsStore = S.changeTurns[task.id] || {};

  const cumulativeAt = (value) => {
    if (value === current && live.length) return live;
    if (turnsStore[value]) return turnsStore[value];
    if (value === current) return live;
    return null;
  };

  const cumulative = cumulativeAt(turn) || (turn === current ? live : null);

  let turnFiles = [];
  if (cumulative && cumulative.length) {
    // The tracker stamps each file with the last turn that changed it: that is authoritative. Only files without a
    // stamp (older tasks) fall back to comparing against the previous turn's snapshot or to the turn's time window.
    const stamped = (file) => typeof file.turn === 'number';
    let previousByPath = null;
    let window = null;
    if (turn > 1) {
      for (let value = turn - 1; value >= 1; value -= 1) {
        const candidate = cumulativeAt(value);
        if (candidate) { previousByPath = new Map(candidate.map((file) => [file.path, file])); break; }
      }
      if (!previousByPath) window = turnTimeWindow(task, turn);
    }
    turnFiles = cumulative.filter((file) => {
      if (stamped(file)) return file.turn === turn;
      if (turn === 1) return true;
      if (previousByPath) {
        const prev = previousByPath.get(file.path);
        return !prev || prev.latestDiff !== file.latestDiff || prev.status !== file.status
          || prev.additions !== file.additions || prev.deletions !== file.deletions;
      }
      if (!window) return false;
      const updated = Date.parse(file.lastUpdated || '') || 0;
      return updated >= window.start && updated <= window.end;
    });
  } else if (live.length && live.some((f) => f.turn === turn)) {
    turnFiles = live.filter((f) => f.turn === turn);
  }

  if (message.stageId) {
    return turnFiles.filter((file) => !file.stageId || file.stageId === message.stageId);
  }
  return turnFiles;
}

export function artifactKindLabel(artifact) {
  if (artifact.endsWith('.verdict.json')) return 'Veredicto';
  if (artifact.startsWith('proposals/')) return 'Propuesta';
  if (artifact.startsWith('reviews/')) return 'Revisión';
  if (artifact.startsWith('stage-results/')) return 'Salida';
  if (artifact === 'consensus.json') return 'Consenso';
  if (artifact === 'implementation-plan.md') return 'Plan';
  if (artifact === 'summary.md') return 'Resumen';
  if (artifact === 'memory.json') return 'Memoria';
  if (artifact === 'context.md') return 'Contexto';
  return 'Artefacto';
}

/** A Claude-Code-style artifact card: icon, file name + kind, open affordance; the whole card opens the artifact. */

export function artifactCard(artifact) {
  const card = button([], 'artifact', 'artifact-card', { artifact });
  card.title = artifact;
  const copy = element('span', 'artifact-copy');
  copy.append(element('span', 'artifact-name', artifact.split('/').at(-1)), element('span', 'artifact-kind', artifactKindLabel(artifact)));
  card.append(icon(artifact.endsWith('.json') ? 'shield' : 'edit-doc', 'artifact-icon'), copy, icon('arrow-right', 'artifact-open'));
  return card;
}

// Artifact groups the user has expanded by hand; persisted for the session so re-renders keep the state.

export function artifactFold(key, count, buildBody) {
  const details = element('details', 'artifact-fold');
  details.open = S.openArtifactFolds.has(key);
  const summary = element('summary', 'artifact-fold-summary');
  summary.append(icon('chevron-down', 'artifact-fold-chevron'), element('span', '', `Artefactos (${count})`));
  const body = element('div', 'artifact-fold-body');
  buildBody(body);
  details.append(summary, body);
  details.addEventListener('toggle', () => { if (details.open) S.openArtifactFolds.add(key); else S.openArtifactFolds.delete(key); });
  return details;
}

export function renderArtifacts() {
  const root = $('#artifacts'); root.replaceChildren();
  if (!S.selectedTask) return;
  // Delivered at the end: nothing is listed while the agent is still working (a task waiting for a decision does list them).
  if (['queued', 'running'].includes(S.selectedTask.status)) return;
  const artifacts = (S.selectedTask.mode ?? 'pipeline') !== 'pipeline' ? [] : (S.selectedTask.artifacts || []);
  if (!artifacts.length) return;
  root.append(artifactFold(`row:${S.selectedTask.id}`, artifacts.length, (body) => {
    for (const artifact of [...artifacts].reverse()) { const item = button(artifact.split('/').at(-1), 'artifact', 'artifact-button', { artifact }); item.title = artifact; body.append(item); }
  }));
}

export function renderEvents() {
  const root = $('#events'); root.replaceChildren();
  if (!S.selectedTask) { root.append(element('p', 'empty-copy', 'Aún no hay actividad en esta conversación.')); return; }
  const artifacts = (S.selectedTask.mode ?? 'pipeline') !== 'pipeline' ? [] : (S.selectedTask.artifacts || []);
  if (S.selectedTask.results.length) {
    root.append(element('h4', 'metrics-subtitle', 'Etapas'));
    for (const result of [...S.selectedTask.results].reverse().slice(0, 12)) {
      const event = element('div', 'event-item'); event.append(element('span', `event-dot ${statusClass(result.status)}`));
      const copy = element('div');
      copy.append(element('strong', '', `${(S.AGENT_SHORT[result.agent] || result.agent)} · ${result.stageId}`));
      copy.append(element('small', '', `${displayStatus(result.status)}${result.durationMs ? ` · ${(result.durationMs / 1000).toFixed(1)} s` : ''}${result.error ? ` · ${result.error}` : ''}`));
      event.append(copy); root.append(event);
    }
  }
  if (artifacts.length) {
    root.append(artifactFold(`panel:${S.selectedTask.id}`, artifacts.length, (body) => {
      const cards = element('div', 'artifact-cards panel-artifacts');
      for (const artifact of [...artifacts].reverse()) cards.append(artifactCard(artifact));
      body.append(cards);
    }));
  } else if (!S.selectedTask.results.length) {
    root.append(element('p', 'empty-copy', 'Aún no hay actividad en esta conversación.'));
  }
}

export function logLine(entry) {
  const line = element('div', `log-line ${entry.level}`);
  line.append(element('span', 'log-time', entry.time.slice(11, 23)), element('span', 'log-level', entry.level.toUpperCase()), element('span', 'log-scope', entry.scope), element('span', 'log-message', entry.message));
  return line;
}

export function addLog(entry) {
  if (S.logBuffer.some((item) => item.id === entry.id)) return;
  S.logBuffer.push(entry);
  if (S.logBuffer.length > 400) S.logBuffer.shift();
  if (S.activeTab !== 'logs' || $('#drawer').classList.contains('hidden')) return;
  const view = $('#log-view');
  const atBottom = view.scrollHeight - view.scrollTop - view.clientHeight < 40;
  view.append(logLine(entry));
  while (view.childElementCount > 400) view.firstElementChild.remove();
  if (atBottom) view.scrollTop = view.scrollHeight;
}

export async function showLogs() {
  const view = $('#log-view');
  if (!S.logsLoaded) {
    S.logsLoaded = true;
    try { for (const entry of (await api('/api/logs?limit=300')).logs) if (!S.logBuffer.some((item) => item.id === entry.id)) S.logBuffer.push(entry); S.logBuffer.sort((a, b) => a.id - b.id); }
    catch (error) { showNotice(error.message, true); }
  }
  view.replaceChildren(...S.logBuffer.map(logLine));
  view.scrollTop = view.scrollHeight;
}
