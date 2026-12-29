/**
 * Live chat view: the conversations of every agent, read-only (`ADR-0006`).
 * With every agent mixed, or one conversation with its header, its pinned request and its rail.
 * It keeps a bounded window of turns and follows the end until the reader scrolls up.
 */
import { api } from '../api.js';
import { element, icon, safeStorage } from '../dom.js';
import { applyTranslations, onLocaleChange, t, tPlural } from '../i18n.js';
import { S } from '../state.js';
import { ChatHead } from './chat/chat-head.js';
import { ChatNav } from './chat/chat-nav.js';
import { chatRows } from './chat/chat-rows.js';
import { ChatSidebar } from './chat/chat-sidebar.js';
import { isEdit, toRows, toTurns } from './chat/chat-turns.js';
import { Typing } from './chat/chat-typing.js';
import { eventMatches, FeedModel, FIRST_LOAD, MAX_EVENTS, sessionMatches } from './radar-feed-model.js';
import { FeedSource } from './radar-feed-source.js';
import { FeedRowList } from './radar-feed-list.js';
import { apiLabel } from './radar-feed-rows.js';
import { elapsed } from './radar-graph.js';
import { isRunning } from './radar-model.js';
import { actionIcon } from './radar-icons.js';
import { morph } from './radar-morph.js';

const AT_END_PX = 48;
const DRAW_EVERY = 80;
const API_PROVIDERS = ['deepseek', 'openrouter'];
const TURNS_STEP = 30;
/** Phases of an agent that is on screen but has nothing in progress. */
const RESTING = new Set(['idle', 'waiting_input', 'error']);

export class RadarFeedView {
  /** `onSession(session)` tells which conversation is chosen; `onChange()`, that the counts changed. */
  constructor(root, { onSession, onChange, onOpenFile, resolveFile }) {
    this.root = root;
    this.onSession = onSession;
    this.onChange = onChange;
    this.onOpenFile = onOpenFile;
    this.resolveFile = resolveFile;
    this.model = new FeedModel();
    this.scan();
    this.filters = {
      provider: '',
      workspace: '',
      apiProvider: '',
      sessionId: '',
      thoughts: safeStorage('get', 'asteroide.feed.thoughts') !== '0',
      tools: safeStorage('get', 'asteroide.feed.tools') !== '0',
      treeMode: safeStorage('get', 'asteroide.feed.tree') === '1',
    };
    this.view = {
      open: new Set(),
      full: new Map(),
      notes: new Map(),
      // What the user opened or closed, the diffs read, how much of a new text is written, and rows to make again.
      folds: new Map(),
      diffs: new Map(),
      typed: new Map(),
      touched: new Map(),
      mixed: true,
      phaseOf: (id) => this.radarOf(this.model.sessions.get(id))?.phase,
      onFold: (key, open, node) => this.fold(key, open, node),
      onPick: (id) => this.pick(id),
      onExpand: (ev, button) => this.expand(ev, button),
      onOpenFile: (fullPath, opts) => this.onOpenFile?.(fullPath, opts),
    };
    this.visible = false;
    this.source = new FeedSource(this.model, {
      query: () => this.query(),
      accepts: (ev, session) => eventMatches(ev, session, this.filters),
      onLoad: () => this.loaded(),
      onAdd: (added) => this.noteAdded(added),
      onFail: () => this.fail(),
    });
    this.typing = new Typing(this.view.typed, (id) => this.model.events.find((e) => e.id === id)?.content.length || 0, () => this.draw());
    this.buildShell();
    this.reset();
    onLocaleChange(() => this.draw());
  }

  reset() {
    this.following = true;
    this.shown = TURNS_STEP;
    this.turns = 0;
    // One conversation is read whole; the server keeps up to 500 messages of each.
    this.limit = this.filters.sessionId ? MAX_EVENTS : FIRST_LOAD;
    this.unread = 0;
    this.typing.reset();
  }

  buildShell() {
    this.side = element('nav', 'feed-side');
    this.side.id = 'radar-feed-sessions';
    this.side.dataset.i18nAriaLabel = 'feed.conversations';
    this.sidebar = new ChatSidebar(this.side, { onPick: (id) => this.pick(id), stateOf: (s) => this.stateOf(s), startOf: (s) => this.starts.get(s.id) || this.radarOf(s)?.startedAtMs || 0 });

    const bar = element('div', 'feed-bar');
    this.sideToggle = element('button', 'radar-chip feed-side-toggle');
    this.sideToggle.type = 'button';
    this.sideToggle.setAttribute('aria-controls', this.side.id);
    this.sideToggle.setAttribute('aria-expanded', 'false');
    this.sideToggle.dataset.i18nAriaLabel = 'feed.conversations';
    this.sideToggle.append(icon('messages'), this.translated('', 'feed.conversations'));
    this.sideToggle.onclick = () => this.toggleSide(!this.root.classList.contains('is-side-open'));
    this.apiChips = element('div', 'feed-toggles');
    const types = element('div', 'feed-toggles');
    types.setAttribute('role', 'group');
    types.dataset.i18nAriaLabel = 'feed.showWhat';
    types.append(
      this.typeToggle('thoughts', 'brain', 'feed.thoughts'),
      this.typeToggle('tools', 'terminal', 'feed.actions'),
      this.treeToggle = this.viewModeToggle(),
    );
    bar.append(this.sideToggle, this.apiChips, types, this.translated('feed-range', 'feed.rangeReadOnly'));

    this.head = new ChatHead(() => this.pick(''));
    this.scroller = element('div', 'feed-scroll');
    this.scroller.tabIndex = 0;
    this.scroller.setAttribute('role', 'region');
    this.scroller.dataset.i18nAriaLabel = 'feed.messages';
    this.status = element('div', 'feed-status');
    this.status.setAttribute('role', 'status');
    this.earlier = element('button', 'radar-chip feed-earlier', t('feed.earlier'));
    this.earlier.dataset.i18n = 'feed.earlier';
    this.earlier.type = 'button';
    this.earlier.onclick = () => void this.showEarlier();
    this.list = element('div', 'feed-list');
    this.scroller.append(this.earlier, this.status, this.list);
    this.rows = new FeedRowList(this.scroller, this.list, this.view, chatRows);
    this.scroller.addEventListener('scroll', () => this.noteScroll(), { passive: true });
    new ResizeObserver(() => {
      if (this.following) this.scroller.scrollTop = this.scroller.scrollHeight;
    }).observe(this.scroller);

    this.jump = element('button', 'feed-jump hidden');
    this.jump.type = 'button';
    this.jump.onclick = () => {
      this.following = true;
      this.unread = 0;
      this.shown = TURNS_STEP;
      this.draw();
    };
    const main = element('div', 'feed-main');
    main.append(bar, this.head.root, this.scroller, this.jump);
    this.nav = new ChatNav(main, this.scroller, this.list, () => { this.following = false; });
    this.root.append(this.side, main);
    applyTranslations(this.root);
    this.root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.root.classList.contains('is-side-open')) {
        this.toggleSide(false);
        this.sideToggle.focus();
      }
    });
  }

  /** A text that repaints itself when the catalogs arrive or the language changes. */
  translated(className, key) {
    const node = element('span', className, t(key));
    node.dataset.i18n = key;
    return node;
  }

  typeToggle(name, iconName, key) {
    const btn = element('button', 'radar-chip');
    btn.type = 'button';
    btn.append(actionIcon(iconName), this.translated('', key));
    const paint = () => {
      btn.classList.toggle('selected', this.filters[name]);
      btn.setAttribute('aria-pressed', String(this.filters[name]));
    };
    btn.onclick = () => {
      this.filters[name] = !this.filters[name];
      safeStorage('set', `asteroide.feed.${name}`, this.filters[name] ? '1' : '0');
      paint();
      void this.reload();
    };
    paint();
    return btn;
  }

  viewModeToggle() {
    const btn = element('button', 'radar-chip');
    btn.type = 'button';
    const paint = () => {
      btn.classList.toggle('selected', this.filters.treeMode);
      btn.setAttribute('aria-pressed', String(this.filters.treeMode));
      btn.textContent = this.filters.treeMode ? t('feed.modeTree') : t('feed.modeFlat');
      btn.title = t('feed.modeGroupLabel');
    };
    btn.onclick = () => {
      this.filters.treeMode = !this.filters.treeMode;
      safeStorage('set', 'asteroide.feed.tree', this.filters.treeMode ? '1' : '0');
      paint();
      this.draw();
    };
    onLocaleChange(paint);
    paint();
    return btn;
  }

  toggleSide(open) {
    this.root.classList.toggle('is-side-open', open);
    this.sideToggle.setAttribute('aria-expanded', String(open));
  }

  /* ---------- connection ---------- */

  /** Only reads while it is on screen, so the server can rest. */
  setVisible(visible) {
    if (visible === this.visible) return;
    this.visible = visible;
    if (!visible) {
      this.source.close();
      clearTimeout(this.drawTimer);
      clearInterval(this.clockTimer);
      this.typing.stop();
      this.drawTimer = null;
      return;
    }
    this.clockTimer = setInterval(() => this.tickClocks(), 1000);
    this.source.open();
    void this.reload();
  }

  setFilters({ provider, workspace }) {
    const changed = provider !== this.filters.provider || workspace.trim() !== this.filters.workspace;
    if (!changed) {
      // The radar has news: who is active, in what phase and with how many tokens.
      if (this.visible && this.model.ready) this.draw();
      return;
    }
    Object.assign(this.filters, { provider, workspace: workspace.trim(), apiProvider: '', sessionId: '' });
    if (this.visible) void this.reload();
  }

  noteAdded(added) {
    if (!this.following) {
      this.unread += added;
    }
    this.drawTimer ??= setTimeout(() => this.draw(), DRAW_EVERY);
  }

  reload() {
    this.reset();
    return this.source.load();
  }

  query() {
    const f = this.filters;
    const query = new URLSearchParams({ limit: String(this.limit) });
    const roles = ['user', 'assistant', 'system', f.thoughts && 'thinking_summary', f.tools && 'tool_event'];
    query.set('roles', roles.filter(Boolean).join(','));
    if (f.apiProvider || f.provider) query.set('provider', f.apiProvider || f.provider);
    if (f.workspace) query.set('workspace', f.workspace);
    if (f.sessionId) query.set('sessionId', f.sessionId);
    return query;
  }

  loaded() {
    this.failed = false;
    if (this.wanted) this.openSession(this.wanted);
    this.draw();
  }

  fail() {
    this.failed = true;
    this.draw();
  }

  /* ---------- actions ---------- */

  pick(id) {
    if (this.filters.sessionId === id) return;
    this.filters.sessionId = id;
    this.toggleSide(false);
    const session = this.model.sessions.get(id);
    if (session || !id) this.onSession?.(session || null);
    this.drawSessions();
    void this.reload();
  }

  /** Opens the conversation of an agent of the radar. */
  openSession(radarId) {
    const session = this.model.sessionOf(radarId);
    this.wanted = session || this.model.ready ? '' : radarId;
    this.filters.apiProvider = '';
    // An unknown one gives the empty message instead of the chats of others.
    this.pick(session?.id || radarId);
  }

  async showEarlier() {
    this.following = false;
    this.shown += TURNS_STEP;
    if (this.shown > this.turns && this.limit < MAX_EVENTS) {
      this.limit = MAX_EVENTS;
      await this.source.load();
    } else {
      this.draw();
    }
  }

  async expand(ev, button) {
    const { open, full, notes } = this.view;
    if (open.has(ev.id)) {
      open.delete(ev.id);
      full.delete(ev.id);
    } else {
      notes.delete(ev.id);
      if (ev.isTruncated) {
        button.disabled = true;
        button.textContent = t('common.loading');
        try {
          full.set(ev.id, (await api(`/api/feed/event?id=${encodeURIComponent(ev.id)}`)).content);
        } catch (err) {
          notes.set(ev.id, err.message);
          this.touch(button);
          this.draw();
          return;
        }
      }
      open.add(ev.id);
      this.following = false;
    }
    this.touch(button);
    this.draw();
  }

  /** The row that holds this node is made again in the next drawing. */
  touch(node) {
    const key = node.closest?.('.message')?.dataset.key;
    if (key) this.view.touched.set(key, (this.view.touched.get(key) || 0) + 1);
    return key;
  }

  fold(key, open, node) {
    this.view.folds.set(key, open);
    const row = this.touch(node);
    // Opening a block to read it also pauses the follow.
    if (open) this.following = false;
    const ev = open && this.model.events.find((e) => e.id === key);
    if (ev && isEdit(ev)) void this.loadDiff(ev, row);
    this.draw();
  }

  /** Change of the file now in its repository: the providers do not save the one of each moment. */
  async loadDiff(ev, row) {
    const put = (value) => {
      this.view.diffs.set(ev.id, value);
      this.view.touched.set(row, (this.view.touched.get(row) || 0) + 1);
      this.draw();
    };
    try {
      const file = await this.resolveFile?.(ev.metadata.tool.target);
      if (!file?.relPath) return put({ note: t('feed.diffOutside') });
      const query = new URLSearchParams({ path: file.relPath, mode: 'head' });
      const { diff } = await api(`/api/workspace/git/diff?${query}`);
      return put(diff?.trim() ? { text: diff } : { note: t('feed.diffNone') });
    } catch (err) {
      return put({ note: err.message });
    }
  }

  /** What the radar knows of the agent of a conversation. */
  radarOf(session) {
    return session && S.radarSnapshot?.sessions?.find((s) => s.id === (session.radarSessionId || session.id));
  }

  isLive(id) {
    const agent = this.radarOf(this.model.sessions.get(id));
    if (!agent?.active || RESTING.has(agent.phase)) return false;
    // Its turn ended and only a command goes on: the radar says that it runs one, but it is not the agent.
    return agent.phase !== 'running_command' || !this.backgroundOf(id).length || this.busy.has(id);
  }

  /** Commands that the agent left working. Without the agent on screen, what the log says is old. */
  backgroundOf(id) {
    return this.radarOf(this.model.sessions.get(id))?.active ? this.background.get(id) || [] : [];
  }

  stateOf(session) {
    const active = Boolean(this.radarOf(session)?.active);
    // With one conversation in view, only its messages are loaded: of the others, the radar knows.
    const loaded = !this.filters.sessionId || this.filters.sessionId === session.id;
    if (loaded) return { active, working: active && this.isLive(session.id), background: this.backgroundOf(session.id).length };
    const id = session.radarSessionId || session.id;
    const open = active ? (S.radarSnapshot.recentEvents || []).filter((e) => e.sessionId === id && isRunning(e)) : [];
    const background = new Set(open.filter((e) => e.status === 'background').map((e) => e.callId)).size;
    const working = active && (this.radarOf(session).phase !== 'running_command' || open.some((e) => e.status === 'running'));
    return { active, working, background };
  }

  /** One pass over the events: start of the turn, open calls and commands in the background of each one. */
  scan() {
    const starts = new Map();
    this.busy = new Set();
    this.background = new Map();
    for (const ev of this.model.events) {
      const id = ev.sessionId;
      if (ev.role === 'user' || !starts.has(id)) starts.set(id, ev.timestamp);
      const tool = ev.metadata?.tool;
      if (!tool || tool.endedAtMs) continue;
      if (tool.status === 'running') this.busy.add(id);
      if (tool.status === 'background') this.background.set(id, [...(this.background.get(id) || []), ev]);
    }
    // The ones that are not loaded now keep the last known start, and so their place in the list.
    this.starts = new Map([...(this.starts || []), ...starts]);
  }

  tickClocks() {
    for (const node of this.list.querySelectorAll('.chat-elapsed')) node.textContent = elapsed(Date.now() - Number(node.dataset.since));
  }


  count(provider) {
    const all = [...this.model.sessions.values()];
    return provider ? all.filter((s) => s.provider === provider).length : all.length;
  }

  /* ---------- drawing ---------- */

  noteScroll() {
    const { scrollHeight, scrollTop, clientHeight } = this.scroller;
    if (!clientHeight) return;
    this.following = scrollHeight - scrollTop - clientHeight < AT_END_PX;
    if (this.following) this.unread = 0;
    this.drawJump();
    this.navFrame ??= requestAnimationFrame(() => {
      this.navFrame = null;
      this.nav.sync();
    });
  }

  drawJump() {
    this.jump.classList.toggle('hidden', this.following || !this.list.childElementCount);
    const text = this.unread ? tPlural('feed.newMessages', this.unread) : t('feed.toEnd');
    if (this.jump.dataset.text === text) return;
    this.jump.dataset.text = text;
    this.jump.replaceChildren(icon('arrow-down'), text);
  }

  draw() {
    clearTimeout(this.drawTimer);
    this.drawTimer = null;
    if (!this.visible) return;
    this.scan();
    const events = this.model.events.filter((ev) => eventMatches(ev, this.model.sessions.get(ev.sessionId), this.filters));
    this.view.mixed = !this.filters.sessionId;
    const tree = this.view.mixed && this.filters.treeMode;
    const turns = toTurns(events, { isLive: (id) => this.isLive(id), backgroundOf: (id) => this.backgroundOf(id), rootOf: tree ? (id) => this.model.sessions.get(id)?.parentSessionId || id : null });
    // New turns do not take away the ones above while they are read.
    if (!this.following && this.turns) this.shown += Math.max(0, turns.length - this.turns);
    this.turns = turns.length;
    const rows = toRows(turns.slice(-this.shown));
    this.typing.note(rows, this.following);
    this.list.classList.toggle('is-tree', tree);
    this.rows.draw(rows, this.model.sessions, this.following);
    const more = turns.length > this.shown || (events.length >= this.limit && this.limit < MAX_EVENTS);
    this.earlier.classList.toggle('hidden', !more);
    this.treeToggle.classList.toggle('hidden', !this.view.mixed);
    this.drawStatus(rows.length);
    this.head.draw(this.model.sessions.get(this.filters.sessionId), this.radarOf(this.model.sessions.get(this.filters.sessionId)));
    this.drawSessions();
    this.nav.update(this.view.mixed ? [] : rows.filter((row) => row.role === 'user'));
    this.drawJump();
    this.onChange?.();
  }

  drawStatus(count) {
    const f = this.filters;
    let title = '';
    let text = '';
    if (this.failed) {
      title = t('feed.failed');
      text = t('feed.retrying');
    } else if (!this.model.ready) {
      title = t('feed.readingAgents');
    } else if (!count) {
      const filtered = f.sessionId || f.provider || f.apiProvider || f.workspace || !f.thoughts || !f.tools;
      title = filtered ? t('feed.noneFiltered') : t('feed.none');
      text = filtered ? t('feed.changeFilter') : t('feed.willAppear');
    }
    this.status.classList.toggle('hidden', !title);
    if (this.status.dataset.text === title + text) return;
    this.status.dataset.text = title + text;
    this.status.replaceChildren(element('strong', '', title), element('p', 'muted', text));
  }

  drawSessions() {
    const f = this.filters;
    this.sidebar.draw({
      sessions: [...this.model.sessions.values()].filter((s) => sessionMatches(s, f)),
      selected: f.sessionId,
      missing: [...new Set(this.model.sources.filter((s) => s.state === 'unavailable' && !s.wsl).map((s) => s.label))],
    });
    this.drawApiChips();
  }

  /** DeepSeek and OpenRouter have no log of their own: they are seen through OpenCode (`D-017`). */
  drawApiChips() {
    const base = { ...this.filters, apiProvider: '' };
    const found = API_PROVIDERS.filter((id) => [...this.model.sessions.values()].some((s) => s.apiProvider === id && sessionMatches(s, base)));
    morph(this.apiChips, found.map((id) => {
      const on = this.filters.apiProvider === id;
      const chip = element('button', `radar-chip${on ? ' selected' : ''}`, apiLabel(id));
      chip.type = 'button';
      chip.dataset.key = id;
      chip.setAttribute('aria-pressed', String(on));
      chip.title = t('feed.modelsOf', { name: apiLabel(id) });
      chip.onclick = () => {
        Object.assign(this.filters, { apiProvider: on ? '' : id, sessionId: '' });
        void this.reload();
      };
      return chip;
    }));
  }
}
