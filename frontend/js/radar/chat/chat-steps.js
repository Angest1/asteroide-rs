/**
 * Steps inside a turn of the chat: text, thoughts, actions and the diff of an edited file.
 * Every text of an agent is untrusted: it only goes in as text nodes or through `renderMarkdown`.
 */
import { element, icon } from '../../dom.js';
import { renderUnifiedDiff } from '../../editor-view.js';
import { t, tPlural } from '../../i18n.js';
import { renderMarkdown } from '../../markdown.js';
import { elapsed } from '../radar-graph.js';
import { eventAction } from '../radar-icons.js';
import { commandPurpose, isRunning, preview, shortCommand } from '../radar-model.js';
import { actionLine, asAction, badge, clock, moreButton, pathDisplayParts, toolState } from '../radar-feed-rows.js';
import { countWork, isEdit } from './chat-turns.js';

/** While a turn runs, its open group shows only the newest actions. */
const LIVE_ROWS = 6;

/**
 * A block that opens and closes. `view.folds` keeps what the user chose, so an update never undoes it;
 * without a choice it is open while `auto` is true.
 */
export function fold({ key, className, summaryClass, auto = false }, summary, view, fill) {
  const open = view.folds.get(key) ?? auto;
  const box = element('details', `fold ${className}`);
  box.dataset.key = key;
  box.dataset.controlled = '';
  box.open = open;
  const head = element('summary', `fold-summary ${summaryClass}`);
  head.append(...summary, icon('chevron-right', 'step-chevron'));
  head.onclick = (e) => {
    e.preventDefault();
    view.onFold(key, !open, head);
  };
  box.append(head);
  if (open) fill(box);
  return box;
}

export function markdownNode(className, text) {
  const node = element('div', `${className} markdown`);
  node.append(renderMarkdown(text));
  // The chat is read-only: a block of code can be copied, never written to the project.
  for (const apply of node.querySelectorAll('.code-apply')) apply.remove();
  return node;
}

export function workTitle(events) {
  const work = countWork(events);
  return [
    work.files && tPlural('feed.work.files', work.files),
    work.commands && tPlural('feed.work.commands', work.commands),
    work.actions && tPlural('feed.work.actions', work.actions),
    work.thoughts && tPlural('feed.work.thoughts', work.thoughts),
  ].filter(Boolean).join(' · ') || t('feed.work.messages');
}

export function workSummary(events) {
  const { failed } = countWork(events);
  const nodes = [element('span', 'step-group-title', workTitle(events))];
  if (failed) nodes.push(element('span', 'step-failed', t('feed.withError', { count: failed })));
  return nodes;
}

function textStep(ev, view, className) {
  const typed = view.typed.get(ev.id);
  const full = view.full.get(ev.id) ?? ev.content;
  const box = element('div', className);
  box.dataset.key = ev.id;
  box.append(markdownNode('step-text-body', typed === undefined ? full : full.slice(0, typed)));
  if (ev.isTruncated) box.append(moreButton(ev, view.open.has(ev.id), view));
  const note = view.notes.get(ev.id);
  if (note) box.append(element('p', 'feed-note', note));
  return box;
}

function thoughtStep(ev, view, live) {
  const text = view.full.get(ev.id) ?? ev.content;
  const first = preview(ev.content.replace(/[*#`]/g, '').replace(/\s+/g, ' ').trim(), 140);
  return fold({ key: ev.id, className: 'step-thought', summaryClass: 'step-thought-summary', auto: live }, [
    element('span', 'step-verb', t('feed.thought')), element('span', 'step-target', first),
  ], view, (box) => {
    const body = element('div', 'reasoning-content');
    body.append(markdownNode('', text));
    if (ev.isTruncated) body.append(moreButton(ev, view.open.has(ev.id), view));
    box.append(body);
  });
}

function noteStep(ev) {
  const code = ev.metadata?.milestone;
  const known = code || ev.content;
  const label = t(`feed.milestone.${known}`, null, known);
  const detail = code && ev.content && ev.content !== code ? ` · ${preview(ev.content, 80)}` : '';
  const wrap = element('div', 'feed-milestone');
  wrap.dataset.key = ev.id;
  if (code) wrap.dataset.milestone = code;
  const pill = element('span', 'feed-milestone-label', `${label}${detail} `);
  pill.append(clock(ev));
  wrap.append(pill);
  return wrap;
}

function detailRow(label, value) {
  const row = element('div', 'step-detail-row');
  row.append(element('span', 'step-detail-label', label), element('span', 'step-detail-value', value));
  return row;
}

/** Facts of a call. What a command printed is never read nor shown (`D-011`). */
function detailRows(ev, action) {
  const rows = [detailRow(t('log.time'), new Date(ev.timestamp).toLocaleTimeString())];
  if (isRunning(action)) rows.push(detailRow(t('log.duration'), toolState(action)));
  else if (action.endedAtMs) rows.push(detailRow(t('log.duration'), elapsed(action.endedAtMs - action.timestampMs)));
  if (action.toolName) rows.push(detailRow(t('feed.tool'), action.toolName));
  return rows;
}

function actionSummary(action) {
  const { label } = eventAction(action);
  const target = element('span', 'step-target');
  const purpose = commandPurpose(action);
  if (action.commandSummary && !purpose) {
    target.classList.add('step-text');
    target.append(element('span', 'step-prompt', '$ '), shortCommand(action.commandSummary));
  } else if (action.targetPath && !action.commandSummary) {
    const { prefix, name } = pathDisplayParts(action.targetPath);
    if (prefix) target.append(element('span', 'feed-path-prefix', prefix));
    target.append(element('span', 'step-file-name', name));
  } else {
    target.textContent = actionLine(action);
  }
  const nodes = [badge(action), element('span', 'step-verb', label), target];
  const state = toolState(action);
  if (state) nodes.push(element('span', `step-state${isRunning(action) ? ' tone-exec' : ''}`, state));
  return nodes;
}

function openButton(ev, action, view) {
  const open = element('button', 'step-open-diff', t('feed.openInPanel'));
  open.type = 'button';
  open.onclick = () => view.onOpenFile(action.targetPath, { preferDiff: isEdit(ev) });
  return open;
}

function fileDetails(ev, action, view) {
  const body = element('div', 'step-action-details step-file-details');
  const bar = element('div', 'step-file-toolbar');
  const path = element('span', 'step-file-path', action.targetPath);
  path.title = action.targetPath;
  bar.append(path);
  const diff = view.diffs.get(ev.id);
  const lines = diff?.text ? diff.text.split('\n').filter((l) => !/^(\+\+\+|---)/.test(l)) : [];
  if (lines.length) {
    const stats = element('span', 'change-stats');
    stats.append(
      element('span', 'stat-add', `+${lines.filter((l) => l[0] === '+').length}`),
      element('span', 'stat-del', `-${lines.filter((l) => l[0] === '-').length}`),
    );
    bar.append(stats);
  }
  bar.append(openButton(ev, action, view));
  body.append(bar);
  if (diff?.text) {
    const host = element('div', 'step-file-diff');
    host.append(renderUnifiedDiff(diff.text));
    body.append(host, element('p', 'step-file-note', t('feed.diffNow')));
  } else {
    body.append(element('p', 'step-file-empty', diff?.note || t('common.loading')));
  }
  return body;
}

function actionStep(ev, view) {
  const action = asAction(ev);
  const failed = action.status === 'error';
  const className = `step-disclosure step-action${failed ? ' is-failed' : ''}`;
  return fold({ key: ev.id, className, summaryClass: 'step-action-summary' }, actionSummary(action), view, (box) => {
    if (isEdit(ev)) {
      box.append(fileDetails(ev, action, view));
      return;
    }
    const body = element('div', 'step-action-details');
    if (action.commandSummary) body.append(element('pre', 'step-detail-code', action.commandSummary));
    else if (action.targetPath) body.append(detailRow(t('feed.path'), action.targetPath));
    if (action.detailRedacted && !action.commandSummary) body.append(element('div', 'step-detail-value', action.detailRedacted));
    body.append(...detailRows(ev, action));
    if (action.targetPath && !action.commandSummary) body.append(openButton(ev, action, view));
    box.append(body);
  });
}

function progressOf(events) {
  const prog = events.findLast((e) => e.metadata?.mcpProgress)?.metadata.mcpProgress;
  if (!prog) return null;
  const wrap = element('div', 'feed-mcp-progress');
  const track = element('div', 'feed-mcp-track');
  const bar = element('div', 'feed-mcp-fill');
  bar.style.transform = `scaleX(${(prog.total > 0 ? Math.max(0.04, Math.min(1, prog.progress / prog.total)) : 0.35).toFixed(3)})`;
  track.append(bar);
  wrap.append(track, element('small', 'muted', [
    t('feed.mcpProgress'),
    prog.total ? t('feed.mcpProgressPct', { progress: Math.round(prog.progress), total: Math.round(prog.total) }) : String(Math.round(prog.progress)),
    prog.message || '',
  ].filter(Boolean).join(' · ')));
  return wrap;
}

function groupStep(step, view, live) {
  const key = `group:${step.key}`;
  return fold({ key, className: 'step-group', summaryClass: 'step-group-summary', auto: live }, workSummary(step.events), view, (box) => {
    const list = element('div', 'step-group-list');
    // Opened by itself it shows what happens now; opened by the user, or asked for, all of it.
    const whole = view.folds.has(key) || view.folds.get(`${key}:all`);
    const shown = whole ? step.events : step.events.slice(-LIVE_ROWS);
    if (shown.length < step.events.length) {
      const more = element('button', 'step-earlier', tPlural('feed.earlierSteps', step.events.length - shown.length));
      more.type = 'button';
      more.onclick = () => view.onFold(`${key}:all`, true, more);
      list.append(more);
    }
    const last = step.events[step.events.length - 1];
    for (const ev of shown) list.append(ev.role === 'thinking_summary' ? thoughtStep(ev, view, live && ev === last) : actionStep(ev, view));
    box.append(list);
    const progress = live && progressOf(step.events);
    if (progress) box.append(progress);
  });
}

/** Element of a step. `live`: it is the last one of a turn in progress. */
export function stepNode(step, view, { live = false, final = false } = {}) {
  const [ev] = step.events;
  if (step.kind === 'group') return groupStep(step, view, live);
  if (step.kind === 'thought') return thoughtStep(ev, view, live);
  if (step.kind === 'note') return noteStep(ev);
  return textStep(ev, view, final ? 'step-final-answer' : 'step-narration');
}
