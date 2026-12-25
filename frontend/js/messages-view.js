/** Message list rendering (SRP: chat log nodes only). */
import { S } from './state.js';
import { artifactCard, artifactsForStage, filesForMessage } from './artifacts-view.js';
import { inlineDiffPreviewCard, openChangesFile, renderChangesView } from './changes-view.js';
import { captureLogScrollStates, restoreLogScrollStates, scheduleChatPin, scheduleChatRail } from './chat-view.js';
import { taskActive } from './composer.js';
import { renderLive } from './render.js';
import { selectTask } from './tasks-view.js';
import { renderTerminalsView } from './terminals-view.js';
import { detectTaskCompletions } from './alerts.js';
import { $, brandAvatar, button, element, icon } from './dom.js';
import { ROLE_NAMES, duration, fmtCost, fmtTokens, fullDate, stamp } from './format.js';
import { renderMarkdown } from './markdown.js';
import { createDiffCodeViewer } from './diff-viewer.js';
import { displayOrder, stepBlocks } from './chat-order.js';

export function collapseTurnPanels() {
  S.openDiffCards.clear();
  S.openNestedDiffs.clear();
  S.openTerminals.clear();
  S.userManipulatedAccordion = false;
  S.userExpandedFilePaths.clear();
  S.observabilityActiveFilePath = null;
  S.autoExpandedPath = null;
  for (const el of document.querySelectorAll('.inline-diff-card[open], .inline-file-accordion[open], .terminal-item[open], .file-change-accordion[open]')) {
    el.dataset.programmatic = '1';
    el.open = false;
  }
  renderTerminalsView();
  renderChangesView();
}

/** Announce each task that transitions from an active state to a finished one. */

export function detectCompletions() {
  if (!S.state) return;
  detectTaskCompletions(S.state.tasks, S.ACTIVE_STATUSES, S.selectedTaskId, S.AGENT_NAMES, selectTask, collapseTurnPanels);
}


/* ---------- configuration panel (flow / agents) ---------- */

export function scheduleRender() {
  if (S.renderQueued) return;
  S.renderQueued = true;
  const wait = Math.max(0, 120 - (performance.now() - S.lastLiveRender));
  // Timers (not requestAnimationFrame) so a backgrounded tab keeps its state current instead of freezing.
  setTimeout(() => { S.renderQueued = false; S.lastLiveRender = performance.now(); renderLive(); }, wait);
}

export function messageAgentLabel(message, task) {
  const stage = task.pipeline.find((item) => item.id === message.stageId);
  const name = S.AGENT_SHORT[message.agent] || 'Agente';
  const showRole = (task.mode ?? 'pipeline') === 'pipeline' && stage;
  return { name, role: showRole ? ROLE_NAMES[stage.role] || stage.role.toUpperCase() : '' };
}

export function isUserInteractingWithLog(el, options = {}) {
  if (!el) return false;
  const bubble = el.closest('.agent-bubble') || el.closest('.message') || el;
  const fold = el.closest('.fold') || el;
  if (!options.ignoreHover && (el.matches(':hover') || fold.matches(':hover') || bubble.matches(':hover'))) return true;
  if (el.contains(document.activeElement) || bubble.contains(document.activeElement)) return true;
  const selection = document.getSelection?.();
  if (selection && !selection.isCollapsed && selection.anchorNode && bubble.contains(selection.anchorNode)) return true;
  if (el.dataset.scrolledUp === 'true') return true;
  return (el.scrollHeight - el.scrollTop - el.clientHeight) > 35;
}

// The idle countdown lives on a stable fold key (`task:index:kind`), not on the element, so a manual scroll-up
// survives updates. While a message streams its node is updated in place (see updateStreamingNode) instead of
// rebuilt, so the transcript never flickers.

export function foldKey(item) { return item.closest('.fold')?.dataset?.key || item.className; }

export function scheduleFoldResume(key, until) {
  if (S.foldResumeTimers.has(key)) return;
  const timer = setTimeout(() => {
    S.foldResumeTimers.delete(key);
    S.foldManualUntil.delete(key);
    for (const el of document.querySelectorAll('.tool-list, .reasoning-content, .activity-list')) {
      if (foldKey(el) === key) { delete el.dataset.scrolledUp; el.scrollTop = el.scrollHeight; }
    }
  }, Math.max(0, until - Date.now()));
  S.foldResumeTimers.set(key, timer);
}

/** Stop following and (re)arm the idle timer; the panel returns to the bottom by itself when the user stops. */

export function markFoldManual(item) {
  const key = foldKey(item);
  item.dataset.scrolledUp = 'true';
  const until = Date.now() + S.FOLLOW_RESUME_MS;
  S.foldManualUntil.set(key, until);
  if (S.foldResumeTimers.has(key)) { clearTimeout(S.foldResumeTimers.get(key)); S.foldResumeTimers.delete(key); }
  scheduleFoldResume(key, until);
}

export function clearFoldFollow(item) {
  const key = foldKey(item);
  delete item.dataset.scrolledUp;
  if (S.foldResumeTimers.has(key)) { clearTimeout(S.foldResumeTimers.get(key)); S.foldResumeTimers.delete(key); }
  S.foldManualUntil.delete(key);
}

export function attachLogScrollListeners(el) {
  el.addEventListener('scroll', () => {
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 35;
    if (atBottom) clearFoldFollow(el);
    else markFoldManual(el);
  }, { passive: true });
}

/** Main transcript: follows automatically when at the bottom, stops when scrolled up (no automatic snap-back timer). */

export function detailsBlock(key, summaryNode, body, openByDefault) {
  const details = element('details', 'fold');
  details.dataset.key = key;
  details.open = S.openDetails.has(key) || (openByDefault && !S.openDetails.has(`closed:${key}`));
  details.append(summaryNode, body);
  details.addEventListener('toggle', () => {
    if (details.dataset.programmatic) { delete details.dataset.programmatic; return; }
    if (details.open) {
      S.openDetails.add(key);
      S.openDetails.delete(`closed:${key}`);
      const scrollable = details.querySelector('.tool-list, .reasoning-content, .activity-list');
      if (scrollable && !isUserInteractingWithLog(scrollable)) {
        requestAnimationFrame(() => { scrollable.scrollTop = scrollable.scrollHeight; });
      }
    } else {
      S.openDetails.delete(key);
      S.openDetails.add(`closed:${key}`);
    }
  });
  details.addEventListener('pointerleave', () => {
    const scrollable = details.querySelector('.tool-list, .reasoning-content, .activity-list');
    if (scrollable && scrollable.dataset.scrolledUp !== 'true') { scrollable.scrollTop = scrollable.scrollHeight; clearFoldFollow(scrollable); }
  });
  return details;
}

/**
 * While a message streams, the harness only reports output tokens when each model request ends, so the live figure is an
 * estimate from the text produced so far (about 4 characters per token). It is replaced by the real count when the turn ends.
 */

export function effectiveUsage(message) {
  const usage = message.usage;
  if (!message.streaming) return usage;
  const estimate = Math.ceil(((message.content?.length ?? 0) + (message.reasoning?.length ?? 0)) / 4);
  const base = usage ?? {};
  if (estimate <= (base.outputTokens ?? 0)) return usage ? { ...usage, estimated: false } : usage;
  const extra = estimate - (base.outputTokens ?? 0);
  return { ...base, outputTokens: estimate, totalTokens: (base.totalTokens ?? 0) + extra, estimated: true };
}

/** Messages from a user message up to (not including) the next one: one interaction. */

export function interactionOf(task, userIndex) {
  const replies = [];
  for (let i = userIndex + 1; i < task.messages.length && task.messages[i].role !== 'user'; i += 1) replies.push(task.messages[i]);
  const total = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0, costUsd: 0, durationMs: 0, toolCalls: 0 };
  let answered = 0;
  for (const message of replies) {
    if (message.role === 'system') continue;
    answered += 1;
    const usage = effectiveUsage(message); if (!usage) continue;
    total.inputTokens += usage.inputTokens ?? 0; total.outputTokens += usage.outputTokens ?? 0; total.cacheReadTokens += usage.cacheReadTokens ?? 0;
    total.cacheWriteTokens += usage.cacheWriteTokens ?? 0; total.reasoningTokens += usage.reasoningTokens ?? 0; total.costUsd += usage.costUsd ?? 0;
    total.durationMs += usage.durationMs ?? 0; total.toolCalls += usage.toolCalls ?? 0;
    total.totalTokens += usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) + (usage.outputTokens ?? 0);
  }
  const clean = Object.fromEntries(Object.entries(total).filter(([, value]) => value > 0));
  return { count: replies.length, answered, usage: Object.keys(clean).length ? clean : null };
}

export function usageBar(usage) {
  const bar = element('div', 'usage-bar');
  const chip = (iconName, text, title, className = '') => {
    const node = element('span', `usage-chip ${className}`);
    if (iconName) node.append(icon(iconName, 'chip-icon'));
    node.append(document.createTextNode(text));
    node.title = title;
    bar.append(node);
  };
  const prompt = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
  const tilde = usage.estimated ? '~' : '';
  if (usage.inputTokens !== undefined) chip('arrow-down', ` ${fmtTokens(usage.inputTokens)} entrada`, 'Tokens de entrada nuevos (sin caché)');
  if (usage.outputTokens !== undefined) chip('arrow-up', ` ${tilde}${fmtTokens(usage.outputTokens)} salida`, usage.estimated ? 'Estimado mientras escribe; se corrige al terminar' : 'Tokens generados por el modelo');
  if (usage.cacheReadTokens) chip('zap', ` ${fmtTokens(usage.cacheReadTokens)} caché${prompt ? ` (${Math.round(usage.cacheReadTokens / prompt * 100)}%)` : ''}`, 'Tokens leídos de la caché del prompt y porcentaje del prompt total', 'cache');
  if (usage.cacheWriteTokens) chip('edit', ` ${fmtTokens(usage.cacheWriteTokens)} escritos`, 'Tokens escritos a la caché', 'cache');
  if (usage.reasoningTokens) chip('brain', ` ${fmtTokens(usage.reasoningTokens)} razonamiento`, 'Tokens de razonamiento');
  if (usage.totalTokens) chip('zap', ` ${tilde}${fmtTokens(usage.totalTokens)} total`, 'Total de tokens de este mensaje');
  if (usage.contextTokens) chip('', `ctx ${fmtTokens(usage.contextTokens)}${usage.contextWindow ? ` / ${fmtTokens(usage.contextWindow)} (${Math.round(usage.contextTokens / usage.contextWindow * 100)}%)` : ''}`, 'Contexto de la última petición al modelo');
  if (usage.costUsd) chip('', fmtCost(usage.costUsd), 'Costo estimado reportado por el harness', 'cost');
  if (usage.durationMs) chip('clock', ` ${duration(usage.durationMs)}`, 'Duración del turno');
  if (usage.toolCalls) chip('tool', ` ${usage.toolCalls}`, 'Llamadas a herramientas');
  if (usage.model) chip('', usage.model, 'Modelo', 'model');
  return bar;
}

export function findingsFor(task, message, index) {
  if (message.role !== 'agent' || !message.stageId || message.streaming) return null;
  const role = task.pipeline.find((stage) => stage.id === message.stageId)?.role;
  if (role !== 'reviewer' && role !== 'security') return null;
  const last = task.messages.findLastIndex((entry) => entry.stageId === message.stageId && entry.role === 'agent' && !entry.superseded);
  if (last !== index) return null;
  const list = (task.findings || []).filter((finding) => finding.source === message.stageId);
  return list.length ? list : null;
}

export function findingsTable(findings) {
  const box = element('div', 'findings');
  const table = element('table'); const head = element('tr');
  for (const label of ['Severidad', 'Ubicación', 'Hallazgo']) head.append(element('th', '', label));
  table.append(head);
  const labels = { blocker: 'bloqueante', major: 'mayor', minor: 'menor', info: 'info' };
  for (const finding of findings) {
    const row = element('tr');
    row.append(element('td', '', '')); row.firstChild.append(element('span', `sev ${finding.severity}`, labels[finding.severity] || finding.severity));
    row.append(element('td', 'finding-where', finding.file ? `${finding.file}${finding.line ? `:${finding.line}` : ''}` : '—'));
    const text = element('td', '', finding.description);
    if (finding.suggestion) text.append(element('span', 'finding-suggestion', finding.suggestion));
    row.append(text); table.append(row);
  }
  box.append(table);
  return box;
}

/** Text of a reasoning step: from its start to the next reasoning step (or the end of the reasoning). */
function reasoningStepText(message, index) {
  const segments = message.segments || [];
  const next = segments.slice(index + 1).find((segment) => segment.kind === 'reasoning');
  return (message.reasoning || '').slice(segments[index].start, next ? next.start : undefined);
}

function reasoningStepNode(key) {
  const summary = element('summary', 'fold-summary', '');
  const body = element('pre', 'reasoning-content', '');
  attachLogScrollListeners(body);
  const block = detailsBlock(key, summary, body, false);
  block.classList.add('step-thought');
  block.dataset.kind = 'reasoning';
  return block;
}

function detailRow(label, value) {
  const row = element('div', 'step-detail-row');
  row.append(element('span', 'step-detail-label', label), element('code', 'step-detail-value', value));
  return row;
}

const TOOL_VERBS = [
  [/^(read|view|cat|open)/i, 'Leer'],
  [/^(edit|write|multiedit|patch|apply|create|notebookedit)/i, 'Editado'],
  [/^(grep|glob|search|find|rg)/i, 'Buscar'],
  [/^(ls|list|dir)/i, 'Listar'],
  [/^(web|fetch|browse|http)/i, 'Web'],
  [/^(task|agent|subagent)/i, 'Agente'],
  [/^todo/i, 'Tareas'],
];

function looksLikePath(value) {
  return !/\s/.test(value) && (/[\\/]/.test(value) || /\.\w{1,8}$/.test(value));
}

/** One line of a step: a muted verb, then its target in the foreground (a file shows only its name). */
function stepLine(summary, verb, target, title) {
  summary.append(element('span', 'step-verb', verb));
  if (!target) return;
  const path = looksLikePath(target);
  const node = element('span', path ? 'step-target step-file-name' : 'step-target', path ? target.split(/[\\/]/).pop() : target);
  node.title = title || target;
  summary.append(node);
}

function stepChevron() { return icon('chevron-right', 'step-chevron'); }

function actionStepNode(text, stepKey) {
  const summary = element('summary', 'fold-summary step-action-summary');
  const [name, ...detail] = text.split(/\s[·:]\s/);
  const verb = TOOL_VERBS.find(([pattern]) => pattern.test(name))?.[1] || name;
  stepLine(summary, verb, detail.join(' · '));
  summary.append(stepChevron());
  const body = element('div', 'step-action-details');
  body.append(detailRow('Herramienta', name));
  if (detail.length) body.append(detailRow('Detalle', detail.join(' · ')));
  const block = detailsBlock(stepKey, summary, body, false);
  block.classList.add('step-disclosure');
  block.dataset.kind = 'tool';
  return block;
}

function legacyToolItem(text, key) {
  const item = element('li');
  item.append(actionStepNode(text, key));
  return item;
}

function terminalForStep(message, command) {
  return [...(S.taskTerminals || [])].reverse().find((proc) => (
    proc.stageId === message.stageId && String(proc.command || '').trim() === command.trim()
  ));
}

function commandStepNode(text, stepKey, message) {
  const summary = element('summary', 'fold-summary step-action-summary');
  summary.append(element('span', 'step-prompt', '$'), element('span', 'step-text', text), stepChevron());
  const body = element('div', 'step-action-details');
  body.append(element('pre', 'step-detail-code', text));
  const block = detailsBlock(stepKey, summary, body, false);
  block.classList.add('step-disclosure');
  block.dataset.kind = 'command';
  updateCommandStep(block, text, message);
  return block;
}

function updateCommandStep(item, text, message) {
  const body = item.querySelector(':scope > .step-action-details');
  const code = body.querySelector(':scope > .step-detail-code');
  if (code.textContent !== text) code.textContent = text;
  const process = terminalForStep(message, text);
  let meta = body.querySelector(':scope > .step-command-meta');
  const outputs = body.querySelectorAll(':scope > .step-command-output');
  for (const extra of [...outputs].slice(1)) extra.remove();
  let output = outputs[0] ?? null;
  const failed = process && process.status !== 'running' && process.exitCode;
  if (!failed) meta?.remove();
  else {
    const state = `exit ${process.exitCode}`;
    if (!meta) { meta = element('div', 'step-command-meta'); body.append(meta); }
    if (meta.textContent !== state) meta.textContent = state;
  }
  const shown = process?.output?.trimEnd().slice(-8000) || '';
  if (shown && !output) { output = element('pre', 'step-command-output'); body.append(output); }
  if (!shown) output?.remove();
  else if (output.textContent !== shown) output.textContent = shown;
}

/** A changed file of this turn: its git diff opens inline, with a shortcut to the full changes view. */
function fileStepNode(segment, stepKey, message, task) {
  const summary = element('summary', 'fold-summary step-action-summary');
  stepLine(summary, 'Editado', segment.path);
  summary.append(element('span', 'step-stats'), stepChevron());
  const body = element('div', 'step-action-details step-file-details');
  const toolbar = element('div', 'step-file-toolbar');
  toolbar.append(element('code', 'step-file-path', segment.path));
  const open = element('button', 'step-open-diff', 'Ver en Cambios');
  open.type = 'button';
  open.addEventListener('click', () => openChangesFile(segment.path));
  toolbar.append(open);
  body.append(toolbar, element('div', 'step-file-diff'));
  const block = detailsBlock(stepKey, summary, body, false);
  block.classList.add('step-disclosure');
  block.dataset.kind = 'file';
  block.addEventListener('toggle', () => { if (block.open) fillFileDiff(block, block._segment, block._message, block._task); });
  updateFileStep(block, segment, message, task);
  return block;
}

/** The diff is built only while the row is open, and rebuilt when the file's stats move. */
function fillFileDiff(item, segment, message, task) {
  if (!item.open) return;
  const slot = item.querySelector(':scope > .step-action-details > .step-file-diff');
  const file = filesForMessage(task, message).find((entry) => entry.path === segment.path);
  const signature = file ? `${file.additions}:${file.deletions}:${file.latestDiff?.length ?? 0}:${file.hunks?.length ?? 0}` : 'none';
  if (slot.dataset.sig === signature) return;
  slot.dataset.sig = signature;
  slot.replaceChildren(file && (file.hunks?.length || file.latestDiff)
    ? createDiffCodeViewer(file)
    : element('div', 'step-file-empty', 'Aún no hay diff disponible para este archivo.'));
}

function updateFileStep(item, segment, message, task) {
  item._segment = segment; item._message = message; item._task = task;
  const stats = item.querySelector(':scope > summary > .step-stats');
  stats.replaceChildren();
  if (segment.additions > 0) stats.append(element('span', 'stat-add', `+${segment.additions}`));
  if (segment.deletions > 0) stats.append(element('span', 'stat-del', `-${segment.deletions}`));
  if (!segment.additions && !segment.deletions) stats.append(element('span', 'stat-neutral', '0'));
  fillFileDiff(item, segment, message, task);
}

function textStepNode() {
  const body = element('div', 'markdown');
  body.dataset.kind = 'text';
  return body;
}

/** A decision the agent asked and its answer, as two compact lines instead of the raw question block. */
function questionStepNode() {
  const box = element('div', 'step-question');
  box.dataset.kind = 'question';
  return box;
}

function updateQuestionStep(node, segment) {
  const signature = `${segment.header}|${segment.question}|${segment.answer ?? ''}`;
  if (node.dataset.sig === signature) return;
  node.dataset.sig = signature;
  const ask = element('div', 'step-question-ask');
  ask.append(element('span', 'step-verb', segment.header || 'Pregunta'), element('span', 'step-target', segment.question));
  const answer = element('div', segment.answer === undefined ? 'step-question-answer pending' : 'step-question-answer');
  answer.append(element('span', 'step-verb', 'Respuesta'), element('span', 'step-target', segment.answer ?? 'Esperando tu respuesta'));
  node.replaceChildren(ask, answer);
}

function stepNode(segment, stepKey, message, task) {
  if (segment.kind === 'question') return questionStepNode();
  if (segment.kind === 'reasoning') return reasoningStepNode(stepKey);
  if (segment.kind === 'text') return textStepNode();
  if (segment.kind === 'command') return commandStepNode(segment.text, stepKey, message);
  if (segment.kind === 'file') return fileStepNode(segment, stepKey, message, task);
  return actionStepNode(segment.text, stepKey);
}

/** Whether the stage is a review: its verdict JSON is shown as a findings table, not as a code block. */
function isReviewing(task, message) {
  return ['reviewer', 'security'].includes(task.pipeline.find((stage) => stage.id === message.stageId)?.role);
}

function paintText(node, text) {
  node._target = text; node._shown = text.length;
  if (node.dataset.rendered === text) return;
  try { node.replaceChildren(renderMarkdown(text)); }
  catch { node.replaceChildren(element('pre', 'reasoning-content', text)); console.warn('Markdown render failed'); }
  node.dataset.rendered = text;
}

const SMOOTH = !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/** Live text is revealed a few characters per frame so it flows instead of arriving in bursts. */
function typeInto(node, text) {
  node._target = text;
  if (!SMOOTH) { paintText(node, text); return; }
  if (node._shown === undefined) node._shown = Math.max(0, text.length - 160);
  if (node._typing) return;
  node._typing = true;
  let painted = 0;
  const frame = (time) => {
    const target = node._target;
    if (!node.isConnected || node._shown >= target.length) { node._typing = false; return; }
    node._shown = Math.min(target.length, node._shown + Math.max(2, Math.ceil((target.length - node._shown) / 10)));
    if (time - painted > 40 || node._shown >= target.length) {
      painted = time;
      const slice = target.slice(0, node._shown);
      try { node.replaceChildren(renderMarkdown(slice)); }
      catch { node.replaceChildren(element('pre', 'reasoning-content', slice)); }
      node.dataset.rendered = slice;
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

function groupNode(key) {
  const summary = element('summary', 'fold-summary step-group-summary');
  const body = element('div', 'step-group-list');
  const block = detailsBlock(key, summary, body, false);
  block.classList.add('step-group');
  block.dataset.kind = 'group';
  return block;
}

const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

function groupTitle(items) {
  const kinds = items.map(({ segment }) => segment.kind);
  const files = kinds.filter((kind) => kind === 'file').length;
  const commands = kinds.filter((kind) => kind === 'command').length;
  const thoughts = kinds.filter((kind) => kind === 'reasoning').length;
  const others = kinds.length - files - commands - thoughts;
  return [
    files && plural(files, 'archivo editado', 'archivos editados'),
    commands && plural(commands, 'comando', 'comandos'),
    others && plural(others, 'acción', 'acciones'),
    thoughts && plural(thoughts, 'razonamiento', 'razonamientos'),
  ].filter(Boolean).join(' · ');
}

/** Header of a group of actions: what it holds, with the total of changed lines. */
function syncGroupHeader(group, items) {
  const summary = group.querySelector(':scope > summary');
  const title = groupTitle(items);
  const files = items.filter(({ segment }) => segment.kind === 'file').map(({ segment }) => segment);
  const added = files.reduce((sum, file) => sum + (file.additions || 0), 0);
  const removed = files.reduce((sum, file) => sum + (file.deletions || 0), 0);
  const signature = `${title}|${added}|${removed}`;
  if (summary.dataset.sig === signature) return;
  summary.dataset.sig = signature;
  summary.replaceChildren();
  summary.append(element('span', 'step-group-title', title));
  if (added || removed) {
    const stats = element('span', 'change-stats');
    if (added) stats.append(element('span', 'stat-add', `+${added}`));
    if (removed) stats.append(element('span', 'stat-del', `-${removed}`));
    summary.append(stats);
  }
  summary.append(stepChevron());
}

/** One accordion for a whole finished turn: everything the agent did before its final answer. */
function turnNode(key) {
  const summary = element('summary', 'fold-summary step-group-summary');
  const body = element('div', 'step-turn-list');
  const block = detailsBlock(key, summary, body, false);
  block.classList.add('step-group', 'step-turn');
  block.dataset.kind = 'turn';
  return block;
}

function syncTurnHeader(turn, blocks) {
  const summary = turn.querySelector(':scope > summary');
  const items = blocks.flatMap((block) => block.items).filter(({ segment }) => !['text', 'question'].includes(segment.kind));
  const files = items.filter(({ segment }) => segment.kind === 'file').map(({ segment }) => segment);
  const added = files.reduce((sum, file) => sum + (file.additions || 0), 0);
  const removed = files.reduce((sum, file) => sum + (file.deletions || 0), 0);
  const title = groupTitle(items) || 'Mensajes intermedios';
  const signature = `${title}|${added}|${removed}`;
  if (summary.dataset.sig === signature) return;
  summary.dataset.sig = signature;
  summary.replaceChildren(element('span', 'step-group-title', title));
  if (added || removed) {
    const stats = element('span', 'change-stats');
    if (added) stats.append(element('span', 'stat-add', `+${added}`));
    if (removed) stats.append(element('span', 'stat-del', `-${removed}`));
    summary.append(stats);
  }
  summary.append(stepChevron());
}

/** A thought, on its own or as a row of a group: its text, and whether it is the one being written right now. */
function updateThought(node, message, index, stepKey, live) {
  const thought = reasoningStepText(message, index);
  const thoughtSummary = node.querySelector(':scope > summary');
  const label = `Razonamiento · ${thought.length.toLocaleString()} caracteres`;
  if (thoughtSummary.textContent !== label) thoughtSummary.textContent = label;
  const body = node.querySelector(':scope > pre.reasoning-content');
  if (body.textContent !== thought) body.textContent = thought;
  // The thought in progress stays open and follows its text; once the turn moves on it folds away unless the user changed it.
  if (live) keepOpen(node, stepKey); else foldAway(node, stepKey);
  if (node.open && !isUserInteractingWithLog(body)) body.scrollTop = body.scrollHeight;
}

function syncRow(list, position, item, key, message, task, live = false) {
  const { segment, index } = item;
  const stepKey = `${key}:seg:${index}`;
  let node = list.children[position];
  if (!node || node.dataset.kind !== segment.kind) {
    const fresh = stepNode(segment, stepKey, message, task);
    if (node) node.replaceWith(fresh); else list.append(fresh);
    node = fresh;
  }
  if (segment.kind === 'file') updateFileStep(node, segment, message, task);
  else if (segment.kind === 'command') updateCommandStep(node, segment.text, message);
  else if (segment.kind === 'reasoning') updateThought(node, message, index, stepKey, live);
}

/** Close, without recording a manual close, a panel that was opened by itself once the turn has moved on. */
function foldAway(node, stepKey) {
  if (!node.dataset.auto || !node.open) return;
  delete node.dataset.auto;
  S.openDetails.delete(stepKey);
  node.dataset.programmatic = '1';
  node.open = false;
}

function keepOpen(node, stepKey) {
  if (S.openDetails.has(`closed:${stepKey}`)) return;
  S.openDetails.add(stepKey);
  if (!node.open) { node.dataset.auto = '1'; node.open = true; }
}

/**
 * Chronological history of a turn: narration, reasoning blocks and groups of consecutive actions (tools, commands,
 * file changes) in the order they happened. The final answer is the last text step. Existing nodes are updated in
 * place so a streaming turn never rebuilds (and collapses) what is shown.
 */
export function syncSteps(wrap, message, key, task) {
  const segments = message.segments || [];
  const reviewing = isReviewing(task, message);
  const lastTextIndex = segments.map((segment) => segment.kind).lastIndexOf('text');
  const items = segments.map((segment, index) => ({ segment, index }));
  if (lastTextIndex < 0 && !message.streaming && message.content?.trim()) {
    items.push({ segment: { kind: 'text', text: message.content }, index: segments.length });
  }
  const blocks = stepBlocks(items);

  const lastTextPosition = blocks.map((block) => block.kind).lastIndexOf('text');
  // A finished turn folds everything before its final answer into one summary; the answer stays visible below it.
  const foldedCount = !message.streaming && lastTextPosition > 0 ? lastTextPosition : 0;
  const present = [...wrap.children].filter((node) => !node.classList.contains('message-step'));
  let turnList = null;
  if (foldedCount) {
    const turnKey = `${key}:turn`;
    let turn = present[0];
    if (!turn || turn.dataset.kind !== 'turn') {
      const fresh = turnNode(turnKey);
      if (turn) turn.replaceWith(fresh); else wrap.prepend(fresh);
      turn = fresh;
      present[0] = fresh;
    }
    syncTurnHeader(turn, blocks.slice(0, foldedCount));
    turnList = turn.querySelector(':scope > .step-turn-list');
  } else if (present[0]?.dataset.kind === 'turn') {
    present[0].remove();
    present.shift();
  }
  const outer = foldedCount ? present.slice(1) : present;
  const inner = turnList ? [...turnList.children] : [];

  blocks.forEach((block, position) => {
    const folded = position < foldedCount;
    const parent = folded ? turnList : wrap;
    const slot = folded ? position : position - foldedCount;
    const pool = folded ? inner : outer;
    const first = block.items[0];
    const stepKey = block.kind === 'group' ? `${key}:grp:${first.index}` : `${key}:seg:${first.index}`;
    let node = pool[slot];
    if (!node || node.dataset.kind !== block.kind) {
      const fresh = block.kind === 'group' ? groupNode(stepKey) : stepNode(first.segment, stepKey, message, task);
      if (node) node.replaceWith(fresh); else if (parent === wrap) wrap.append(fresh); else parent.append(fresh);
      node = fresh;
    }
    const isLast = position === blocks.length - 1;
    if (block.kind === 'group') {
      const live = !!message.streaming && isLast;
      node.classList.toggle('live', live);
      syncGroupHeader(node, block.items, message);
      const list = node.querySelector(':scope > .step-group-list');
      block.items.forEach((item, row) => syncRow(list, row, item, key, message, task, live && row === block.items.length - 1));
      while (list.children.length > block.items.length) list.lastElementChild.remove();
      if (live) keepOpen(node, stepKey); else foldAway(node, stepKey);
      return;
    }
    const { segment, index } = first;
    if (block.kind === 'question') { updateQuestionStep(node, segment); return; }
    if (block.kind === 'text') {
      const isFinal = !message.streaming && position === lastTextPosition;
      node.classList.toggle('step-final-answer', isFinal);
      node.classList.toggle('step-narration', !isFinal);
      const withoutQuestion = segment.text.replace(/```question[\s\S]*?(?:```|$)/gi, '').trimEnd();
      const shown = reviewing && isFinal ? withoutQuestion.replace(/```json\s*[\s\S]*?```\s*$/i, '').trimEnd() : withoutQuestion;
      if (message.streaming && isLast) typeInto(node, shown);
      else paintText(node, shown);
      return;
    }
    updateThought(node, message, index, stepKey, !!message.streaming && isLast);
  });
  if (turnList) while (turnList.children.length > foldedCount) turnList.lastElementChild.remove();
  while (outer.length > blocks.length - foldedCount) outer.pop().remove();

  // While the turn runs, its current step and elapsed time sit below the steps, with a spinner.
  const live = !!message.streaming;
  let status = wrap.querySelector(':scope > .message-step');
  if (live) {
    if (!status) {
      status = element('div', 'message-step');
      const elapsed = element('span', 'live-elapsed muted-time');
      elapsed.dataset.start = String(new Date(message.timestamp).getTime());
      status.append(element('span', 'step-spinner'), element('span', 'step-status-text', ''), elapsed);
    }
    const text = message.step || 'Pensando…';
    const label = status.querySelector('.step-status-text');
    if (label.textContent !== text) label.textContent = text;
    if (status !== wrap.lastElementChild) wrap.append(status);
    status.classList.toggle('solo', !blocks.length);
  } else status?.remove();
}

export function buildMessageNode(message, index, task, flags) {
  const key = `${task.id}:${index}`;
  const role = message.role === 'user' ? 'user' : message.role === 'system' ? 'system' : 'agent';
  const row = element('article', `message ${role}${message.superseded ? ' superseded' : ''}${message.hidden ? ` hidden-msg${message.rewindId ? ' rewound' : ''}` : ''}`);
  const hideButton = () => {
    const isHidden = message.hidden;
    const ic = isHidden ? icon('eye') : icon('eye-off');
    const text = isHidden ? 'Restaurar mensaje' : 'Ocultar mensaje';
    const btn = button(ic, 'hide-message', 'msg-action', { index: String(index), hidden: isHidden ? 'false' : 'true' });
    btn.title = text;
    btn.setAttribute('aria-label', text);
    return btn;
  };
  const canToggle = !flags.active && !message.rewindId;
  row.dataset.index = String(index);
  if (role === 'system') {
    // If the system message is the warning about no files edited, but task has modified files, suppress this false pill
    if (/sin editar ningún archivo/i.test(message.content) && (S.taskChanges.files || []).length > 0) {
      row.classList.add('hidden-msg');
      row.style.display = 'none';
      return row;
    }
    // The note is the message; its timestamp sits below it as its own centered line.
    const note = element('div', 'system-note', flags.restarts > 1 ? `${message.content} (${flags.restarts} reinicios)` : message.content);
    note.title = fullDate(message.timestamp);
    row.append(note);
    row.append(element('span', 'note-time', stamp(message.timestamp)));
    const tools = element('div', 'message-tools center');
    if (!flags.active && task.lastRewindId && /rebobinado/i.test(message.content)) {
      const undoBtn = button(icon('undo'), 'rewind-undo', 'msg-action');
      undoBtn.title = 'Deshacer rebobinado';
      undoBtn.setAttribute('aria-label', 'Deshacer rebobinado');
      tools.append(undoBtn);
    }
    if (canToggle) tools.append(hideButton());
    if (tools.childElementCount) row.append(tools);
    return row;
  }
  if (role === 'user') {
    const isEditing = S.editingMessageIndex === index && !flags.active;
    const meta = element('div', 'message-meta user-meta');
    meta.append(element('span', 'muted-time', stamp(message.timestamp)), element('strong', '', 'Tú'));
    meta.title = fullDate(message.timestamp);
    row.append(meta);
    if (isEditing) {
      const form = element('form', 'message-edit-form');
      form.dataset.index = String(index);
      const textarea = element('textarea', 'message-edit-input');
      textarea.value = message.content;
      textarea.rows = Math.min(10, Math.max(3, message.content.split('\n').length + 1));
      textarea.setAttribute('aria-label', 'Editar mensaje');
      textarea.setAttribute('placeholder', 'Escribe tu mensaje…');
      const actions = element('div', 'message-edit-actions');
      const cancelBtn = button('Cancelar', 'cancel-edit-message', 'secondary-button message-edit-cancel', { index: String(index) });
      cancelBtn.type = 'button';
      const submitBtn = button([icon('check'), ' Guardar y enviar'], 'submit-edit-message', 'primary-button message-edit-submit', { index: String(index) });
      submitBtn.type = 'submit';
      actions.append(cancelBtn, submitBtn);
      form.append(textarea, actions);
      row.append(form);
      requestAnimationFrame(() => {
        textarea.focus();
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        textarea.style.height = 'auto';
        textarea.style.height = `${Math.min(300, Math.max(72, textarea.scrollHeight))}px`;
      });
      return row;
    }
    const bubble = element('div', 'message-bubble user-bubble');
    bubble.append(element('span', 'message-text', message.content));
    row.append(bubble);
    const versions = message.branches || [];
    if (versions.length > 1 && !flags.active) {
      const position = Math.max(0, versions.findIndex((version) => version.id === message.branchActive));
      const nav = element('div', 'branch-nav');
      nav.title = 'Versiones de este mensaje. Cambiar de versión muestra su conversación; los archivos no se restauran.';
      const step = (offset, glyph, label) => {
        const target = versions[position + offset];
        const control = button(glyph, 'switch-branch', 'branch-step', { index: String(index), branch: target?.id ?? '' });
        control.disabled = !target;
        control.setAttribute('aria-label', label);
        return control;
      };
      nav.append(step(-1, '‹', 'Versión anterior'), element('span', 'branch-count', `${position + 1}/${versions.length}`), step(1, '›', 'Versión siguiente'));
      row.append(nav);
    }
    const tools = element('div', 'message-tools');
    if (!flags.active && message.checkpointId && !message.hidden) {
      const rewindBtn = button(icon('rewind'), 'rewind', 'msg-action', { checkpoint: message.checkpointId });
      rewindBtn.title = 'Rebobinar archivos a este turno';
      rewindBtn.setAttribute('aria-label', 'Rebobinar');
      tools.append(rewindBtn);
      row.classList.add('user-rewindable');
    }
    if (canToggle) {
      tools.append(hideButton());
    }
    const copyBtn = button(icon('copy'), 'copy-message', 'msg-action', { index: String(index) });
    copyBtn.title = 'Copiar mensaje';
    copyBtn.setAttribute('aria-label', 'Copiar mensaje');
    tools.append(copyBtn);
    if (!flags.active && !message.hidden) {
      const editBtn = button(icon('edit'), 'edit-message', 'msg-action', { index: String(index) });
      editBtn.title = 'Editar mensaje';
      editBtn.setAttribute('aria-label', 'Editar mensaje');
      tools.append(editBtn);
    }
    if (tools.childElementCount) row.append(tools);
    return row;
  }
  const label = messageAgentLabel(message, task);
  const head = element('div', 'message-meta');
  head.append(brandAvatar(S.AGENT_BRAND[message.agent], S.AGENT_ICONS[message.agent] || 'A', `avatar agent-${message.agent || 'claude'}`));
  head.append(element('strong', '', label.name));
  if (label.role) head.append(element('span', 'role-tag', label.role));
  if (message.streaming) {
    head.append(element('span', 'live-badge', 'TRABAJANDO'));
    const started = element('span', 'live-elapsed muted-time'); started.dataset.start = String(new Date(message.timestamp).getTime());
    head.append(started);
  }
  head.title = fullDate(message.timestamp);
  if (message.superseded) head.append(element('span', 'role-tag', 'REEMPLAZADA'));
  if (message.rewindId) head.append(element('span', 'role-tag', 'REBOBINADO'));
  else if (message.hidden) head.append(element('span', 'role-tag', 'OCULTO'));
  row.append(head);

  const bubble = element('div', 'message-bubble agent-bubble');
  bubble.addEventListener('pointerleave', () => {
    for (const scrollable of bubble.querySelectorAll('.tool-list, .reasoning-content, .activity-list')) {
      if (scrollable.dataset.scrolledUp !== 'true') { scrollable.scrollTop = scrollable.scrollHeight; clearFoldFollow(scrollable); }
    }
  });
  if (message.segments?.length || message.streaming) {
    const steps = element('div', 'steps');
    syncSteps(steps, message, key, task);
    bubble.append(steps);
  } else {
    if (message.tools?.length) {
      const summary = element('summary', 'fold-summary', `Actividad · ${message.tools.length} paso${message.tools.length === 1 ? '' : 's'}`);
      const list = element('ul', 'tool-list');
      attachLogScrollListeners(list);
      for (const [toolIndex, tool] of message.tools.slice(-60).entries()) {
        list.append(legacyToolItem(tool, `${key}:tools:${toolIndex}`));
      }
      bubble.append(detailsBlock(`${key}:tools`, summary, list, message.streaming));
    }
    if (message.reasoning?.trim()) {
      const summary = element('summary', 'fold-summary', `Razonamiento · ${message.reasoning.length.toLocaleString()} caracteres`);
      const shown = message.reasoning;
      const reasoningKey = `${key}:reasoning`;
      // While the model is reasoning, the panel opens by itself and follows the newest text; a manual close is respected.
      if (message.streaming && !S.openDetails.has(`closed:${reasoningKey}`)) S.openDetails.add(reasoningKey);
      // The (potentially huge) body is only built while the block is open.
      const body = element('pre', 'reasoning-content', S.openDetails.has(reasoningKey) ? shown : '');
      attachLogScrollListeners(body);
      const block = detailsBlock(reasoningKey, summary, body, false);
      block.addEventListener('toggle', () => {
        if (block.open) {
          if (!body.textContent) body.textContent = shown;
          if (!isUserInteractingWithLog(body)) requestAnimationFrame(() => { body.scrollTop = body.scrollHeight; clearFoldFollow(body); });
        }
      });
      bubble.append(block);
    }
  }
  // Text in a turn with steps is rendered as text steps; the whole content is only shown for turns without them.
  if (message.content && !message.segments?.length) {
    const body = element('div', 'markdown');
    try { body.append(renderMarkdown(messageShownText(task, message))); }
    catch (error) { body.append(element('pre', 'reasoning-content', message.content)); console.warn('Markdown render failed', error); }
    const firstFold = bubble.querySelector(':scope > details.fold');
    if (firstFold) firstFold.before(body); else bubble.prepend(body);
  }
  if (message.outcome === 'interrupted') {
    const flag = element('div', 'message-flag interrupted');
    flag.append(icon('pause'), document.createTextNode(' Respuesta interrumpida'));
    bubble.append(flag);
  }
  if (message.outcome === 'error') {
    const box = element('div', 'message-flag error');
    box.append(icon('alert'), element('strong', '', 'La etapa falló'), element('span', '', message.error || 'Error desconocido.'));
    bubble.append(box);
  }
  if (flags.findings) bubble.append(findingsTable(flags.findings));
  if (message.edited) {
    const flag = element('div', 'message-flag interrupted');
    flag.append(icon('edit-doc'), document.createTextNode(' Salida editada a mano'));
    bubble.append(flag);
  }
  // A finished answer keeps its timestamp and its hover tools on one line, with the tools to the right of the time.
  const tools = !message.streaming ? element('div', 'message-tools') : null;
  if (tools) {
    if (canToggle) tools.append(hideButton());
    if (flags.canRegenerate) {
      const regenBtn = button(icon('refresh'), 'regenerate', 'msg-action');
      regenBtn.title = 'Regenerar respuesta';
      regenBtn.setAttribute('aria-label', 'Regenerar');
      tools.append(regenBtn);
    }
    if (message.content) {
      const copyBtn = button(icon('copy'), 'copy-message', 'msg-action', { index: String(index) });
      copyBtn.title = 'Copiar respuesta';
      copyBtn.setAttribute('aria-label', 'Copiar');
      tools.append(copyBtn);
    }
  }
  if (!message.streaming && message.timestamp) {
    const time = element('div', 'message-time', stamp(message.timestamp));
    if (tools?.childElementCount) {
      const footer = element('div', 'message-footer');
      footer.append(time, tools);
      bubble.append(footer);
    } else {
      bubble.append(time);
    }
  }
  if (effectiveUsage(message)) bubble.append(usageBar(effectiveUsage(message)));
  if (message.role === 'agent') {
    const stageFiles = filesForMessage(task, message);
    if (stageFiles.length && !message.streaming) {
      const diffCard = inlineDiffPreviewCard(stageFiles, `${key}:diff`);
      if (diffCard) bubble.append(diffCard);
    }
  }
  // Artifacts are delivered once the turn has ended, never while the agent is still working.
  if (message.role === 'agent' && message.stageId && !message.streaming) {
    const cards = artifactsForStage(task, message.stageId);
    if (cards.length) {
      const block = element('div', 'artifact-cards');
      for (const artifact of cards) block.append(artifactCard(artifact));
      bubble.append(block);
    }
  }
  row.append(bubble);
  return row;
}

export function renderWelcome(root) {
  root.replaceChildren();
  S.messageNodes.clear();
  const welcome = element('div', 'welcome-card');
  const welcomeIcon = element('div', 'welcome-icon');
  const galaxyImg = element('img', 'welcome-galaxy-img');
  galaxyImg.src = '/galaxy-transparent.png';
  galaxyImg.alt = 'AsteroIDE';
  galaxyImg.width = 84;
  galaxyImg.height = 84;
  welcomeIcon.append(galaxyImg);
  welcome.append(welcomeIcon);
  welcome.append(element('h2', '', '¡Hola! ¿En qué trabajamos hoy?'));
  const suggestions = element('div', 'suggestions');
  for (const text of ['Explícame la estructura de este proyecto', 'Busca errores y propón mejoras', 'Agrega pruebas para el módulo principal', 'Resume los cambios recientes del repositorio']) {
    const item = button(text, 'suggestion', 'suggestion'); item.dataset.text = text; suggestions.append(item);
  }
  welcome.append(suggestions);
  root.append(welcome);
  S.welcomeShown = true;
}

/** Visible text of a message bubble. The verdict JSON is shown as a findings table, so it is not repeated as a raw code block. */
export function messageShownText(task, message) {
  const reviewing = ['reviewer', 'security'].includes(task.pipeline.find((stage) => stage.id === message.stageId)?.role);
  const shown = reviewing && !message.streaming ? message.content.replace(/```json\s*[\s\S]*?```\s*$/i, '').trimEnd() : message.content;
  return shown || message.content;
}

/**
 * Update a streaming message node in place (text, tools, usage) instead of
 * rebuilding it, so fast tool activity never flickers. Returns false when the
 * node lacks an expected part; the caller then falls back to a full rebuild.
 */
export function updateStreamingNode(node, message, index, task) {
  try {
    const bubble = node.querySelector(':scope > .message-bubble');
    if (!bubble) return false;
    const key = `${task.id}:${index}`;
    const tools = message.tools || [];

    const findFold = (selector) => {
      for (const fold of bubble.querySelectorAll(':scope > details.fold')) {
        if (fold.querySelector(selector)) return fold;
      }
      return null;
    };
    if (message.segments?.length || bubble.querySelector(':scope > div.steps')) {
      let steps = bubble.querySelector(':scope > div.steps');
      if (!steps) { steps = element('div', 'steps'); bubble.prepend(steps); }
      syncSteps(steps, message, key, task);
    } else {
      // Turns saved before chronological steps existed: one activity list and one reasoning block.
      // Activity fold: create on the first tool, then append new steps only.
      let toolsFold = findFold(':scope > ul.tool-list');
      if (tools.length && !toolsFold) {
        toolsFold = detailsBlock(`${key}:tools`, element('summary', 'fold-summary', ''), element('ul', 'tool-list'), message.streaming);
        attachLogScrollListeners(toolsFold.querySelector('ul'));
        const answer = bubble.querySelector(':scope > div.markdown');
        const status = bubble.querySelector(':scope > div.message-step');
        if (answer) answer.after(toolsFold); else if (status) status.before(toolsFold); else bubble.append(toolsFold);
      }
      if (toolsFold) {
        const summary = toolsFold.querySelector(':scope > summary');
        const label = `Actividad · ${tools.length} paso${tools.length === 1 ? '' : 's'}`;
        if (summary && summary.textContent !== label) summary.textContent = label;
        const ul = toolsFold.querySelector(':scope > ul.tool-list');
        if (!ul) return false;
        const rendered = ul.children.length;
        if (tools.length > 60 || rendered > tools.length) {
          const start = Math.max(0, tools.length - 60);
          ul.replaceChildren(...tools.slice(-60).map((tool, offset) => legacyToolItem(tool, `${key}:tools:${start + offset}`)));
        } else {
          for (let index = rendered; index < tools.length; index += 1) {
            ul.append(legacyToolItem(tools[index], `${key}:tools:${index}`));
          }
        }
        if (!isUserInteractingWithLog(ul)) { ul.scrollTop = ul.scrollHeight; clearFoldFollow(ul); }
        if (message.streaming && !S.openDetails.has(`closed:${key}:tools`)) {
          S.openDetails.add(`${key}:tools`);
          if (!toolsFold.open) toolsFold.open = true;
        }
      }

      // Reasoning fold: sync text (even when closed, so opening never shows stale text).
      let reasoningFold = findFold(':scope > pre.reasoning-content');
      if (message.reasoning?.trim() && !reasoningFold) {
        const summary = element('summary', 'fold-summary', '');
        const body = element('pre', 'reasoning-content', '');
        attachLogScrollListeners(body);
        reasoningFold = detailsBlock(`${key}:reasoning`, summary, body, false);
        reasoningFold.addEventListener('toggle', () => {
          if (reasoningFold.open && !isUserInteractingWithLog(body)) {
            requestAnimationFrame(() => { body.scrollTop = body.scrollHeight; clearFoldFollow(body); });
          }
        });
        const answer = bubble.querySelector(':scope > div.markdown');
        const toolsFold = findFold(':scope > ul.tool-list');
        const status = bubble.querySelector(':scope > div.message-step');
        if (toolsFold) toolsFold.after(reasoningFold); else if (answer) answer.after(reasoningFold); else if (status) status.before(reasoningFold); else bubble.append(reasoningFold);
      }
      if (reasoningFold) {
        const summary = reasoningFold.querySelector(':scope > summary');
        const label = `Razonamiento · ${message.reasoning.length.toLocaleString()} caracteres`;
        if (summary && summary.textContent !== label) summary.textContent = label;
        const body = reasoningFold.querySelector(':scope > pre.reasoning-content');
        if (!body) return false;
        if (body.textContent !== message.reasoning) body.textContent = message.reasoning;
        if (message.streaming && !S.openDetails.has(`closed:${key}:reasoning`)) {
          S.openDetails.add(`${key}:reasoning`);
          if (!reasoningFold.open) reasoningFold.open = true;
        }
      }
    }

    // Markdown body (turns without text steps only): create on first text, then repaint its content only.
    let body = bubble.querySelector(':scope > div.markdown');
    if (message.content && !body && !message.segments?.length) {
      body = element('div', 'markdown');
      const firstFold = bubble.querySelector(':scope > details.fold');
      const status = bubble.querySelector(':scope > div.message-step');
      if (firstFold) firstFold.before(body); else if (status) status.before(body); else bubble.prepend(body);
    }
    if (body) {
      if (!body.dataset.rendered || body.dataset.rendered !== message.content) {
        try {
          body.replaceChildren(renderMarkdown(messageShownText(task, message)));
          body.dataset.rendered = message.content;
        } catch {
          body.replaceChildren(element('pre', 'reasoning-content', message.content));
          body.dataset.rendered = message.content;
        }
      }
    }

    // Step line and usage chips.
    const stepText = bubble.querySelector(':scope > div.message-step span:last-child');
    if (stepText && stepText.textContent !== (message.step || 'Iniciando agente…')) {
      stepText.textContent = message.step || 'Iniciando agente…';
    }
    const usage = effectiveUsage(message);
    const usageNode = bubble.querySelector(':scope > div.usage-bar');
    if (usage && !usageNode) {
      const fresh = usageBar(usage);
      const cards = bubble.querySelector(':scope > div.artifact-cards');
      if (cards) cards.before(fresh); else bubble.append(fresh);
    } else if (usageNode && usage) {
      usageNode.replaceWith(usageBar(usage));
    } else if (usageNode && !usage) {
      usageNode.remove();
    }
    return true;
  } catch {
    return false;
  }
}

export function renderTyping(root, task) {
  let typing = root.querySelector('.typing-row');
  const tail = task?.messages.at(-1);
  const needs = task && ['queued', 'running'].includes(task.status) && !(tail && tail.streaming);
  if (!needs) { typing?.remove(); return; }
  if (!typing) {
    typing = element('article', 'message agent typing-row');
    const bubble = element('div', 'message-bubble agent-bubble');
    const status = element('div', 'message-step solo'); status.append(element('span', 'step-spinner'), element('span', 'typing-text', ''));
    bubble.append(status); typing.append(bubble);
  }
  typing.querySelector('.typing-text').textContent = task.status === 'queued' ? 'En cola…' : 'Preparando la siguiente etapa…';
  if (typing.parentElement !== root || root.lastElementChild !== typing) root.append(typing);
}

/**
 * Restarts leave two notes each ("El servidor se reinició…", "Reanudando la etapa…") and an empty interrupted reply.
 * Repeated restarts would flood the chat, so only the latest pair is shown, with the number of restarts; the rest
 * stays in the history (visible with "mostrar ocultos").
 */
function restartNoise(task) {
  const restartNote = /^El servidor se reinici/i;
  const resumeNote = /^Reanudando la etapa/i;
  const notes = task.messages.map((message, index) => ({ message, index })).filter(({ message }) => message.role === 'system' && (restartNote.test(message.content) || resumeNote.test(message.content)));
  const restarts = notes.filter(({ message }) => restartNote.test(message.content)).length;
  const lastRestart = notes.findLast?.(({ message }) => restartNote.test(message.content))?.index ?? -1;
  const lastResume = notes.findLast?.(({ message }) => resumeNote.test(message.content))?.index ?? -1;
  const hidden = new Set();
  if (restarts > 1) {
    for (const { index } of notes) if (index !== lastRestart && index !== lastResume) hidden.add(index);
    const lastAgent = task.messages.findLastIndex((message) => message.role === 'agent');
    task.messages.forEach((message, index) => {
      const empty = message.role === 'agent' && message.outcome === 'interrupted' && !message.content?.trim() && !message.segments?.length && !message.reasoning?.trim();
      if (empty && index !== lastAgent) hidden.add(index);
    });
  }
  return { hidden, lastRestart, restarts };
}

export function renderMessages() {
  const root = $('#messages');
  const task = S.selectedTask;
  if (!task) { if (!S.welcomeShown || S.messageNodes.size) renderWelcome(root); return; }
  if (S.welcomeLeaving) return;
  if (S.welcomeShown) {
    const welcome = root.querySelector('.welcome-card');
    if (welcome) {
      // Fade the welcome out when the first message is sent, then render the transcript.
      S.welcomeLeaving = true;
      welcome.classList.add('welcome-leaving');
      setTimeout(() => {
        welcome.remove();
        S.welcomeLeaving = false;
        S.welcomeShown = false;
        S.messageNodes.clear();
        scheduleRender();
      }, 360);
      return;
    }
    root.replaceChildren(); S.messageNodes.clear(); S.welcomeShown = false;
  }
  const active = taskActive(task);
  const lastAgentIndex = task.messages.findLastIndex((message) => message.role !== 'user' && message.role !== 'system' && !message.superseded);
  const quiet = restartNoise(task);
  const seen = new Set();
  let previous = null;
  // A stage still running is shown below the ones that finished beside it.
  displayOrder(task.messages, active).forEach((index) => {
    const message = task.messages[index];
    if (message.hidden && !S.showHidden) return;
    if (quiet.hidden.has(index) && !S.showHidden) return;
    const key = `${task.id}:${index}`;
    seen.add(key);
    const flags = {
      findings: findingsFor(task, message, index),
      active,
      canRegenerate: !active && index === lastAgentIndex && (task.status === 'completed' || task.status === 'failed' || task.status === 'interrupted'),
      isLastAgent: index === lastAgentIndex,
      restarts: index === quiet.lastRestart ? quiet.restarts : 0,
    };
    const interactionTotal = message.role === 'user' ? interactionOf(task, index).usage?.totalTokens ?? 0 : 0;
    const stageArtifacts = message.role === 'agent' && message.stageId ? artifactsForStage(task, message.stageId) : [];
    const isEditing = S.editingMessageIndex === index && !active;
    const stageFiles = filesForMessage(task, message);
    const stageFilesSig = stageFiles.map((f) => `${f.path}:${f.additions}:${f.deletions}:${f.latestDiff?.length ?? 0}`).join(';');
    // Structure (layout, folds, badges) rebuilds the node; streaming content
    // (text, tools, step, usage) only repaints it in place via updateStreamingNode.
    const structSig = [message.role, message.streaming ? 1 : 0, message.outcome ?? '', message.error ?? '', message.superseded ? 1 : 0, message.hidden ? 1 : 0, message.rewindId ? 1 : 0, flags.findings?.length ?? 0, message.edited ? 1 : 0, message.branchActive ?? '', message.branches?.length ?? 0, isEditing ? 1 : 0, flags.canRegenerate ? 1 : 0, flags.restarts, active ? 1 : 0, stageArtifacts.join(','), stageFilesSig, interactionTotal].join('|');
    const segmentSig = (message.segments || []).map((segment) => segment.kind === 'file'
      ? `file:${segment.path}:${segment.additions}:${segment.deletions}`
      : segment.kind === 'question' ? `question:${segment.answer?.length ?? -1}`
      : `${segment.kind}:${segment.kind === 'reasoning' ? segment.start : segment.text?.length ?? 0}`).join(',');
    // Only an agent reply shows its stage's commands; a system note of that stage must not repaint with them.
    const terminalSig = message.role === 'agent' && message.stageId ? (S.taskTerminals || []).filter((proc) => proc.stageId === message.stageId)
      .map((proc) => `${proc.id}:${proc.status}:${proc.output?.length ?? 0}:${proc.output?.slice(-96) ?? ''}:${proc.exitCode ?? ''}`).join(',') : '';
    const contentSig = [message.content.length, message.reasoning?.length ?? 0, message.step ?? '', message.tools?.length ?? 0, segmentSig, terminalSig].join('|');
    let entry = S.messageNodes.get(key);
    // A node that cannot be repainted in place is rebuilt, and the rebuilt one REPLACES it: dropping the reference
    // here left the old node in the chat and added a copy on every update.
    let stale = false;
    if (entry && entry.struct === structSig && entry.content !== contentSig) {
      if (updateStreamingNode(entry.node, message, index, task)) entry.content = contentSig;
      else stale = true;
    }
    if (!entry || stale || entry.struct !== structSig) {
      const prevScrollStates = entry ? captureLogScrollStates(entry.node) : new Map();
      const node = buildMessageNode(message, index, task, flags);
      if (entry) entry.node.replaceWith(node); else {
        // Only a message that appears for the first time animates in; a node rebuilt mid-stream must not,
        // otherwise the entrance replays on every tick and the transcript visibly flickers.
        node.classList.add('enter');
        const clearEnter = () => node.classList.remove('enter');
        node.addEventListener('animationend', clearEnter, { once: true });
        // Fallback for a node created while hidden, where the animation may never run/finish.
        setTimeout(clearEnter, 600);
        if (previous) previous.after(node); else root.prepend(node);
      }
      restoreLogScrollStates(node, prevScrollStates);
      requestAnimationFrame(() => restoreLogScrollStates(node, prevScrollStates));
      entry = { node, struct: structSig, content: contentSig };
      S.messageNodes.set(key, entry);
    } else if (previous && previous.nextSibling !== entry.node) previous.after(entry.node);
    previous = entry.node;
  });
  for (const [key, entry] of [...S.messageNodes]) {
    if (!seen.has(key)) { entry.node.remove(); S.messageNodes.delete(key); }
  }
  renderTyping(root, task);
  scheduleChatPin();
  scheduleChatRail();
}

/* ---------- chat: current-interaction pin ---------- */
