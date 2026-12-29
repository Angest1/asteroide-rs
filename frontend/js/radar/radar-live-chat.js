/**
 * Unified left floating panel & live chat controller (`D-024`, `D-025`).
 * Always anchored on the left over the canvas with card-only translucent styling (no solid strip).
 * Modes: `fixed` (always visible), `auto` (fades after 12s idle, wakes on news or hover), `off`.
 */
import { modelChip } from '../format.js';
import { api } from '../api.js';
import { element, icon, safeStorage } from '../dom.js';
import { onLocaleChange, t, tPlural } from '../i18n.js';
import { agentMark } from './status/agent-mark.js';
import { bindThreadHover, paintThread, splitRun, tie } from './chat/chat-threads.js';
import { eventMatches, FeedModel, toBlocks } from './radar-feed-model.js';
import { FeedRowList } from './radar-feed-list.js';
import { FeedSource } from './radar-feed-source.js';
import { actionLine, asAction, badge, buildMessage, clock, commandNode, projectName, sessionTitle, toolState } from './radar-feed-rows.js';
import { providerMeta } from './radar-graph.js';
import { actionIcon } from './radar-icons.js';
import { preview } from './radar-model.js';
import { flash } from './radar-morph.js';

const STORE_KEY = 'asteroide.graph.chat';
const MODE_KEYS = {
  fixed: { label: 'chat.modeFixed', text: 'chat.modeFixedDesc' },
  auto: { label: 'chat.modeAuto', text: 'chat.modeAutoDesc' },
  off: { label: 'chat.modeOff', text: 'chat.modeOffDesc' },
};
function modeMeta(mode) {
  const keys = MODE_KEYS[mode] || MODE_KEYS.fixed;
  return { label: t(keys.label), text: t(keys.text) };
}
const HIDE_AFTER = 12_000;
const SCROLL_HIDE_MS = 900;
const LOAD = 80;
const SHOWN = 60;
const AT_END_PX = 32;
const DRAW_EVERY = 80;
const NARROW_PX = 760;

/** Reveals the scrollbar thumb only while the user is actively scrolling overflowed content. */
export function bindAutoHideScroll(container) {
  if (!container) return;
  container.classList.add('scroll-on-demand');
  let timer = null;
  const reveal = () => {
    if (container.scrollHeight <= container.clientHeight + 2) {
      container.classList.remove('is-scrolling');
      return;
    }
    container.classList.add('is-scrolling');
    clearTimeout(timer);
    timer = setTimeout(() => container.classList.remove('is-scrolling'), SCROLL_HIDE_MS);
  };
  container.addEventListener('scroll', reveal, { passive: true });
  container.addEventListener('wheel', reveal, { passive: true });
}

const rowMaker = {
  inPlace: (block) => block.role === 'tool_event',
  version: (block, session, view) => [
    sessionTitle(session),
    session?.workspace,
    session?.model,
    block.joined, block.resumes, block.speaker, block.root, block.nested, view.runs.has(block.key),
    ...block.events.map((e) => `${e.content.length}:${e.metadata?.tool?.status || ''}:${e.metadata?.tool?.endedAtMs || ''}:${view.full.has(e.id)}`),
  ].join('|'),
  build: (block, session, view) => {
    const row = element('article', `live-row live-${block.role}${block.joined ? ' is-joined' : ''}${block.nested ? ' is-helper' : ''}`);
    row.dataset.key = block.key;
    paintThread(row, block.root, providerMeta(session?.provider || block.events[0].provider).tones);
    if (block.speaker) row.append(buildHead(block, session, view));
    if (block.role === 'tool_event') {
      const { earlier, shown } = splitRun(block.events);
      const open = view.runs.has(block.key);
      if (earlier.length) row.append(earlierButton(block.key, earlier, open, view));
      for (const ev of open ? block.events : shown) row.append(toolLine(ev, session, view));
    } else {
      const text = buildMessage(block.events[0], view);
      if (block.role === 'thinking_summary') text.prepend(actionIcon('brain'));
      row.append(text);
    }
    return row;
  },
};

function buildHead(block, session, view) {
  const ev = block.events[0];
  const provider = session?.provider || ev.provider;
  const agent = providerMeta(provider).label;
  const title = sessionTitle(session);
  const head = element('button', 'live-who');
  head.type = 'button';
  // The card has no title unless it goes on, so it is said here, cut when it is a whole request.
  head.title = block.resumes ? t('feed.onlyThis') : t('chat.onlySessionTitle', { title: preview(title, 60) });
  head.onclick = () => session && view.onPick(session);
  head.append(
    agentMark(session?.radarSessionId || session?.id || ev.sessionId, provider, { helper: Boolean(session?.parentSessionId) }),
    element('strong', '', block.role === 'user' ? t('chat.youToAgent', { agent }) : agent),
    modelChip(block.events.find((e) => e.metadata?.model)?.metadata.model || session?.model),
    element('span', 'live-where', [session?.parentSessionId && t('feed.subagentBranch'), projectName(session?.workspace)].filter(Boolean).join(' · ')),
    clock(ev),
  );
  if (block.resumes) {
    const talk = element('span', 'live-talk');
    talk.append(element('span', 'live-resumes', t('chat.resumes')), element('span', 'live-talk-name', title));
    head.append(talk);
  }
  return head;
}

/** The line that keeps the first actions of a long run, and says if any of them failed. */
function earlierButton(key, earlier, open, view) {
  const btn = element('button', 'live-earlier');
  btn.type = 'button';
  btn.dataset.key = 'earlier';
  btn.setAttribute('aria-expanded', String(open));
  btn.append(icon('chevron-right'), element('span', '', tPlural('chat.earlierActions', earlier.length)));
  const failed = earlier.filter((ev) => ev.metadata?.tool?.status === 'error').length;
  if (failed) btn.append(element('span', 'live-failed', t('feed.withError', { count: failed })));
  btn.onclick = () => view.onRun(key, !open);
  return btn;
}

function toolLine(ev, session, view) {
  const action = asAction(ev);
  const line = element('div', 'live-tool');
  line.dataset.key = ev.id;
  const text = element('span', 'live-tool-text', actionLine(action));
  line.append(badge(action), text);
  const state = action.status === 'error' ? t('chat.failedTag') : toolState(action);
  if (state) {
    const small = element('small', 'live-state', state);
    small.dataset.key = state;
    line.append(small);
  }
  const isFile = action.targetPath && !action.commandSummary;
  if (isFile || action.commandSummary) {
    line.classList.add('is-clickable');
    line.setAttribute('role', 'button');
    line.tabIndex = 0;
    line.title = t(isFile ? 'inspector.openFile' : 'chat.openCommand');
    const open = (e) => {
      e.stopPropagation();
      if (isFile) view.onOpenFile(action.targetPath, { preferDiff: action.fileAction === 'edit' || action.fileAction === 'write' });
      else view.onOpenCommand(commandNode(ev, session));
    };
    line.onclick = open;
    line.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(e); }
    };
  }
  return line;
}

export class RadarLiveChat {
  constructor(root, panel, toggle, { onPick, onAll, onOpen, onOpenFile, onOpenCommand, onInset, onMode }) {
    Object.assign(this, { root, panel, toggle, onInset, onMode, body: panel.parentElement });
    const saved = safeStorage('get', STORE_KEY);
    // Migrate legacy `panel` -> `fixed` and `0` -> `off` cleanly (`D-024`).
    this.mode = saved === '0' ? 'off' : saved === 'panel' ? 'fixed' : MODE_KEYS[saved] ? saved : 'fixed';
    this.faded = false;
    this.newest = '';
    this.panelOpen = false;
    this.chatActive = false;
    this.following = true;
    this.unread = 0;
    this.asked = new Set();
    this.agent = null;
    this.filters = { provider: '', workspace: '', apiProvider: '', sessionId: '', thoughts: true, tools: true };
    this.model = new FeedModel();
    this.source = new FeedSource(this.model, {
      query: () => this.query(),
      accepts: (ev, session) => eventMatches(ev, session, this.filters),
      onLoad: () => this.loaded(),
      onAdd: (added) => {
        if (!this.following) this.unread += added;
        if (added) this.wake();
        this.drawTimer ??= setTimeout(() => this.draw(), DRAW_EVERY);
      },
      onFail: () => {
        this.failed = true;
        this.draw();
      },
    });
    this.buildShell({ onPick, onAll, onOpen, onOpenFile, onOpenCommand });
    toggle.onclick = () => {
      const names = Object.keys(MODE_KEYS);
      this.setMode(names[(names.indexOf(this.mode) + 1) % names.length]);
    };
    onLocaleChange(() => {
      if (this.all) this.all.textContent = t('feed.viewAll');
      if (this.openBtn) {
        this.openBtn.title = t('feed.openFullChat');
        this.openBtn.setAttribute('aria-label', t('feed.openFullChat'));
      }
      this.setMode(this.mode);
      this.draw();
    });
    this.bindAutoWake();
    const size = new ResizeObserver(() => this.measure());
    if (this.body) size.observe(this.body);
    size.observe(this.panel);
    this.setMode(this.mode);
  }

  buildShell({ onPick, onAll, onOpen, onOpenFile, onOpenCommand }) {
    const head = element('header', 'live-head');
    this.title = element('strong', 'radar-clip');
    this.all = element('button', 'radar-chip', t('feed.viewAll'));
    this.all.type = 'button';
    this.all.onclick = onAll;
    const open = element('button', 'radar-chip live-open');
    open.type = 'button';
    open.title = t('feed.openFullChat');
    open.setAttribute('aria-label', t('feed.openFullChat'));
    open.append(icon('external-link'));
    open.onclick = () => onOpen(this.filters.sessionId);
    this.openBtn = open;
    head.append(this.title, this.all, open);

    this.scroller = element('div', 'live-scroll');
    this.scroller.tabIndex = 0;
    this.scroller.setAttribute('role', 'log');
    this.scroller.setAttribute('aria-live', 'off');
    this.scroller.setAttribute('aria-label', t('chat.lastMessages'));
    this.scroller.dataset.i18nAriaLabel = 'chat.lastMessages';
    bindAutoHideScroll(this.scroller);
    this.status = element('p', 'live-status');
    this.list = element('div', 'live-list');
    this.scroller.append(this.status, this.list);
    this.scroller.addEventListener('scroll', () => this.noteScroll(), { passive: true });
    this.view = {
      whole: true,
      full: new Map(),
      open: new Set(),
      notes: new Map(),
      runs: new Set(),
      onPick,
      onOpenFile,
      onOpenCommand,
      onRun: (key, open) => this.openRun(key, open),
    };
    this.paintHot = bindThreadHover(this.list);
    this.rows = new FeedRowList(this.scroller, this.list, this.view, rowMaker);

    this.jump = element('button', 'radar-chip live-jump hidden');
    this.jump.type = 'button';
    this.jump.onclick = () => {
      this.following = true;
      this.unread = 0;
      this.draw();
    };
    this.root.append(head, this.scroller, this.jump);
  }

  bindAutoWake() {
    this.panel.addEventListener('pointerenter', () => { if (this.mode === 'auto') this.wake(); });
    this.panel.addEventListener('focusin', () => { if (this.mode === 'auto') this.wake(); });
    this.body?.addEventListener('pointermove', (e) => {
      if (this.mode !== 'auto' || !this.faded || !this.panelOpen) return;
      const rect = this.body.getBoundingClientRect();
      if (e.clientX - rect.left <= 24) this.wake();
    }, { passive: true });
  }

  get on() { return this.mode !== 'off'; }

  setMode(mode) {
    this.mode = MODE_KEYS[mode] ? mode : 'fixed';
    safeStorage('set', STORE_KEY, this.mode);
    this.panel.classList.toggle('is-off', !this.on);
    const names = Object.keys(MODE_KEYS);
    const cur = modeMeta(this.mode);
    const next = modeMeta(names[(names.indexOf(this.mode) + 1) % names.length]);
    this.toggle.dataset.mode = this.mode;
    this.toggle.title = `${t('header.radarPanel')}: ${cur.text} → ${next.text}`;
    this.toggle.setAttribute('aria-label', this.toggle.title);
    this.toggle.querySelector('.radar-chat-mode').textContent = cur.label;
    this.onMode?.(this.mode);
    this.sync();
  }

  wake() {
    clearTimeout(this.hideTimer);
    if (this.faded) {
      this.faded = false;
      this.panel.classList.remove('is-faded');
      this.measure();
    }
    if (this.mode === 'auto' && this.panelOpen) {
      this.hideTimer = setTimeout(() => this.fade(), HIDE_AFTER);
    }
  }

  fade() {
    if (!this.following || this.panel.matches(':hover') || this.panel.querySelector(':focus-visible')) {
      this.wake();
      return;
    }
    this.faded = true;
    this.panel.classList.add('is-faded');
    this.measure();
  }

  setPanelState({ panelOpen, chatActive }) {
    const changed = panelOpen !== this.panelOpen || chatActive !== this.chatActive;
    if (!changed) return;
    this.panelOpen = panelOpen;
    this.chatActive = chatActive;
    this.sync();
  }

  sync() {
    const reading = this.on && this.panelOpen && this.chatActive;
    if (reading) {
      this.source.open();
      this.restart();
    } else {
      this.source.close();
      clearTimeout(this.drawTimer);
      this.drawTimer = null;
    }
    this.wake();
    this.measure();
  }

  restart() {
    this.settledTop = 0;
    this.following = true;
    this.unread = 0;
    this.newest = '';
    this.drawHead();
    if (this.on && this.panelOpen && this.chatActive) void this.source.load();
  }

  setFilters({ provider, workspace }) {
    if (provider === this.filters.provider && workspace.trim() === this.filters.workspace) return;
    Object.assign(this.filters, { provider, workspace: workspace.trim() });
    this.restart();
  }

  follow(node) {
    if (node && node.kind !== 'session') return;
    const id = node ? node.id.replace(/^sess:/, '') : '';
    if (id === (this.agent?.id || '')) return;
    this.agent = node ? { id, label: node.label } : null;
    this.filters.sessionId = this.resolve(id);
    this.restart();
  }

  resolve(id) { return (id && this.model.sessionOf(id)?.id) || id; }

  loaded() {
    this.failed = false;
    const id = this.resolve(this.agent?.id || '');
    if (id !== this.filters.sessionId) {
      this.filters.sessionId = id;
      this.restart();
      return;
    }
    const newest = this.model.events.at(-1)?.id || '';
    if (newest !== this.newest) this.wake();
    this.newest = newest;
    this.draw();
  }

  query() {
    const { provider, workspace, sessionId } = this.filters;
    const query = new URLSearchParams({ limit: String(LOAD) });
    for (const [key, value] of Object.entries({ provider, workspace, sessionId })) if (value) query.set(key, value);
    return query;
  }

  measure() {
    const width = this.body?.clientWidth || 0;
    const narrow = width > 0 && width < NARROW_PX;
    this.panel.classList.toggle('is-narrow', narrow);
    const shown = this.on && this.panelOpen && !this.faded;
    if (!width) return;
    const left = shown && !narrow ? this.panel.offsetLeft + this.panel.offsetWidth + 12 : 0;
    const bottom = shown && narrow ? this.panel.offsetHeight + 12 : 0;
    this.onInset?.({ left, bottom });
    this.settle();
  }

  noteScroll() {
    if (this.reachEnd()) return;
    // When the content grows the place does not change: only the reader goes up.
    if (!this.scroller.clientHeight || this.scroller.scrollTop >= this.settledTop) return;
    this.following = false;
    this.drawJump();
  }

  /** At the end there is nothing to jump to, whatever took the reader there. */
  reachEnd() {
    const { scrollHeight, scrollTop, clientHeight } = this.scroller;
    if (!clientHeight || scrollHeight - scrollTop - clientHeight >= AT_END_PX) return false;
    this.following = true;
    this.unread = 0;
    this.drawJump();
    return true;
  }

  /** Opening a run to read it pauses the follow, or the end would take it out of sight. */
  openRun(key, open) {
    if (open) {
      this.view.runs.add(key);
      this.following = false;
    } else this.view.runs.delete(key);
    this.draw();
  }

  settle() {
    if (this.following || this.reachEnd()) this.scroller.scrollTop = this.scroller.scrollHeight;
    this.settledTop = this.scroller.scrollTop;
  }

  draw() {
    clearTimeout(this.drawTimer);
    this.drawTimer = null;
    if (!this.panelOpen || !this.chatActive || !this.on) return;
    const events = this.model.events.filter((ev) => eventMatches(ev, this.model.sessions.get(ev.sessionId), this.filters));
    const blocks = tie(toBlocks(events).slice(-(SHOWN + this.unread)), this.model.sessions);
    this.rows.draw(blocks, this.model.sessions, this.following);
    this.paintHot();
    this.complete(blocks);
    const text = this.failed
      ? `${t('feed.failed')}. ${t('feed.retrying')}`
      : !this.model.ready
        ? t('chat.reading')
        : events.length ? '' : t('chat.empty');
    if (this.status.textContent !== text) this.status.textContent = text;
    this.drawHead();
    this.drawJump();
    this.settle();
  }

  complete(blocks) {
    const shown = new Set(blocks.map((b) => b.key));
    for (const id of this.view.full.keys()) if (!shown.has(id)) this.view.full.delete(id);
    for (const key of this.view.runs) if (!shown.has(key)) this.view.runs.delete(key);
    for (const id of this.asked) if (!shown.has(id)) this.asked.delete(id);
    for (const { events: [ev], role } of blocks) {
      if (!ev.isTruncated || role === 'tool_event' || this.asked.has(ev.id)) continue;
      this.asked.add(ev.id);
      api(`/api/feed/event?id=${encodeURIComponent(ev.id)}`).then(({ content }) => {
        this.view.full.set(ev.id, content);
        this.drawTimer ??= setTimeout(() => this.draw(), DRAW_EVERY);
      }, () => {});
    }
  }

  drawHead() {
    const text = this.agent ? this.agent.label || t('common.agent') : t('chat.liveTitle');
    if (this.title.textContent !== text) {
      this.title.textContent = text;
      flash(this.title);
    }
    this.all.classList.toggle('hidden', !this.agent);
  }

  drawJump() {
    this.jump.classList.toggle('hidden', this.following);
    const text = this.unread ? tPlural('feed.newMessages', this.unread) : t('feed.toEnd');
    if (this.jump.dataset.text === text) return;
    this.jump.dataset.text = text;
    this.jump.replaceChildren(icon('arrow-down'), text);
  }
}
