/**
 * Live chat view: the conversations of every agent, read-only (`ADR-0006`).
 * It keeps a bounded window of rows and follows the end until the reader scrolls up.
 */
import { api } from '../api.js';
import { element, icon, safeStorage } from '../dom.js';
import { applyTranslations, onLocaleChange, t } from '../i18n.js';
import { eventMatches, FeedModel, FIRST_LOAD, MAX_EVENTS, sessionMatches, SHOWN_STEP, toBlocks } from './radar-feed-model.js';
import { FeedSource } from './radar-feed-source.js';
import { FeedRowList } from './radar-feed-list.js';
import { apiLabel, sessionButton } from './radar-feed-rows.js';
import { actionIcon } from './radar-icons.js';
import { morph } from './radar-morph.js';

const AT_END_PX = 48;
const DRAW_EVERY = 80;
const API_PROVIDERS = ['deepseek', 'openrouter'];

export class RadarFeedView {
  /** `onSession(session)` tells which conversation is chosen; `onChange()`, that the counts changed. */
  constructor(root, { onSession, onChange, onOpenFile }) {
    this.root = root;
    this.onSession = onSession;
    this.onChange = onChange;
    this.onOpenFile = onOpenFile;
    this.model = new FeedModel();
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
    this.buildShell();
    this.reset();
    onLocaleChange(() => this.draw());
  }

  reset() {
    this.following = true;
    this.shown = SHOWN_STEP;
    this.limit = FIRST_LOAD;
    this.unread = 0;
  }

  buildShell() {
    this.side = element('nav', 'feed-side');
    this.side.id = 'radar-feed-sessions';
    this.side.dataset.i18nAriaLabel = 'feed.conversations';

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
      this.viewModeToggle(),
    );
    bar.append(this.sideToggle, this.apiChips, types, this.translated('feed-range', 'feed.rangeReadOnly'));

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
    this.rows = new FeedRowList(this.scroller, this.list, this.view);
    this.scroller.addEventListener('scroll', () => this.noteScroll(), { passive: true });
    new ResizeObserver(() => {
      if (this.following) this.scroller.scrollTop = this.scroller.scrollHeight;
    }).observe(this.scroller);
    // Opening a block to read it also pauses the follow.
    this.list.addEventListener('toggle', () => this.noteScroll(), true);

    this.jump = element('button', 'feed-jump hidden');
    this.jump.type = 'button';
    this.jump.onclick = () => {
      this.following = true;
      this.unread = 0;
      this.shown = SHOWN_STEP;
      this.draw();
    };
    const main = element('div', 'feed-main');
    main.append(bar, this.scroller, this.jump);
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
      this.drawTimer = null;
      return;
    }
    this.source.open();
    void this.reload();
  }

  setFilters({ provider, workspace }) {
    const changed = provider !== this.filters.provider || workspace.trim() !== this.filters.workspace;
    if (!changed) {
      if (this.visible) this.drawSessions();
      return;
    }
    Object.assign(this.filters, { provider, workspace: workspace.trim(), apiProvider: '', sessionId: '' });
    if (this.visible) void this.reload();
  }

  noteAdded(added) {
    if (!this.following) {
      this.unread += added;
      this.shown += added;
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
    this.shown += SHOWN_STEP;
    if (this.shown > this.model.events.length && this.limit < MAX_EVENTS) {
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
          this.rows.forget(ev.id);
          this.draw();
          return;
        }
      }
      open.add(ev.id);
      this.following = false;
    }
    this.draw();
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
  }

  drawJump() {
    this.jump.classList.toggle('hidden', this.following || !this.list.childElementCount);
    const text = this.unread ? `${this.unread} ${this.unread === 1 ? 'mensaje nuevo' : 'mensajes nuevos'}` : 'Ir al final';
    if (this.jump.dataset.text === text) return;
    this.jump.dataset.text = text;
    this.jump.replaceChildren(icon('arrow-down'), text);
  }

  draw() {
    clearTimeout(this.drawTimer);
    this.drawTimer = null;
    if (!this.visible) return;
    const events = this.model.events.filter((ev) => eventMatches(ev, this.model.sessions.get(ev.sessionId), this.filters));
    const shown = events.slice(-this.shown);
    const ordered = this.filters.treeMode ? this.orderAsTree(shown) : shown;
    this.list.classList.toggle('is-tree-mode', this.filters.treeMode);
    this.rows.draw(toBlocks(ordered), this.model.sessions, this.following);
    if (this.filters.treeMode) {
      for (const el of this.list.children) {
        if (el.dataset.subagent === 'true') el.classList.add('feed-tree-branch');
      }
    }
    const more = events.length > shown.length || (events.length >= this.limit && this.limit < MAX_EVENTS);
    this.earlier.classList.toggle('hidden', !more);
    this.drawStatus(shown.length);
    this.drawSessions();
    this.drawJump();
    this.onChange?.();
  }

  orderAsTree(events) {
    const byRoot = new Map();
    const rootOf = (ev) => {
      const s = this.model.sessions.get(ev.sessionId);
      return s?.parentSessionId || ev.metadata?.parentSessionId || ev.sessionId;
    };
    for (const ev of events) {
      const root = rootOf(ev);
      if (!byRoot.has(root)) byRoot.set(root, []);
      byRoot.get(root).push(ev);
    }
    const out = [];
    for (const group of byRoot.values()) {
      group.sort((a, b) => {
        const aSub = Boolean(this.model.sessions.get(a.sessionId)?.parentSessionId || a.metadata?.parentSessionId);
        const bSub = Boolean(this.model.sessions.get(b.sessionId)?.parentSessionId || b.metadata?.parentSessionId);
        if (aSub !== bSub) return aSub ? 1 : -1;
        return (a.timestamp - b.timestamp) || (a.seq - b.seq);
      });
      out.push(...group);
    }
    return out;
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
    const sessions = [...this.model.sessions.values()]
      .filter((s) => sessionMatches(s, f))
      .sort((a, b) => b.lastActivityMs - a.lastActivityMs);
    const all = element('button', `feed-session${f.sessionId ? '' : ' selected'}`);
    all.type = 'button';
    all.dataset.key = 'all';
    all.setAttribute('aria-pressed', String(!f.sessionId));
    all.append(icon('messages'), element('strong', '', t('feed.allCount', { count: sessions.length })));
    all.onclick = () => this.pick('');
    const nodes = [all, ...sessions.map((s) => sessionButton(s, s.id === f.sessionId, (id) => this.pick(id)))];
    const missing = [...new Set(this.model.sources.filter((s) => s.state === 'unavailable' && !s.wsl).map((s) => s.label))];
    if (missing.length) {
      const note = element('p', 'feed-missing', t('feed.noHistory', { names: missing.join(', ') }));
      note.dataset.key = 'missing';
      nodes.push(note);
    }
    morph(this.side, nodes);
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
