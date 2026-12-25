/**
 * Live chat over the graph: the latest of every agent, like the comments of a live stream.
 * Read-only. Following an agent of the graph leaves only its conversation.
 */
import { api } from '../api.js';
import { element, icon, safeStorage } from '../dom.js';
import { providerLogo } from '../brand-logos.js';
import { eventMatches, FeedModel, toBlocks } from './radar-feed-model.js';
import { FeedRowList } from './radar-feed-list.js';
import { FeedSource } from './radar-feed-source.js';
import { actionLine, asAction, badge, buildMessage, clock, projectName, sessionTitle, toolState } from './radar-feed-rows.js';
import { providerMeta } from './radar-graph.js';
import { actionIcon } from './radar-icons.js';
import { flash } from './radar-morph.js';

const STORE_KEY = 'asteroide.graph.chat';
/** What the chat button goes through, in order. */
const MODES = {
  fixed: { label: 'Fijo', text: 'siempre visible' },
  auto: { label: 'Auto', text: 'se oculta solo y vuelve con cada novedad' },
  panel: { label: 'Panel', text: 'en el panel lateral' },
  off: { label: 'Apagado', text: 'apagado' },
};
/** With nothing new for this long, the chat of the `auto` mode fades out. */
const HIDE_AFTER = 12_000;
const LOAD = 80;
const SHOWN = 60;
const AT_END_PX = 32;
const DRAW_EVERY = 80;
/** Below this width the chat sits under the graph instead of beside it. */
const NARROW_PX = 760;

const rowMaker = {
  // A list of actions grows and changes line by line.
  inPlace: (block) => block.role === 'tool_event',
  version: (block, session, view) => [
    sessionTitle(session),
    session?.workspace,
    ...block.events.map((e) => `${e.content.length}:${e.metadata?.tool?.status || ''}:${e.metadata?.tool?.endedAtMs || ''}:${view.full.has(e.id)}`),
  ].join('|'),
  build: (block, session, view) => {
    const row = element('article', `live-row live-${block.role}`);
    row.dataset.key = block.key;
    // Every row says who speaks and where, so none depends on the one above.
    row.append(buildHead(block, session, view));
    if (block.role === 'tool_event') {
      for (const ev of block.events) row.append(toolLine(ev));
    } else {
      const text = buildMessage(block.events[0], view);
      if (block.role === 'thinking_summary') text.prepend(actionIcon('brain'));
      row.append(text);
    }
    return row;
  },
};

/** Logo, agent, project and time in one line, so that the text has the whole width. */
function buildHead(block, session, view) {
  const ev = block.events[0];
  const provider = session?.provider || ev.provider;
  const agent = providerMeta(provider).label;
  const head = element('button', 'live-who');
  head.type = 'button';
  head.title = `Ver solo «${sessionTitle(session)}»`;
  head.onclick = () => session && view.onPick(session);
  head.append(
    providerLogo(provider),
    element('strong', '', block.role === 'user' ? `Tú a ${agent}` : agent),
    element('span', 'live-where', [session?.parentSessionId && 'Subagente', projectName(session?.workspace)].filter(Boolean).join(' · ')),
    clock(ev),
  );
  return head;
}

function toolLine(ev) {
  const action = asAction(ev);
  const line = element('div', 'live-tool');
  line.dataset.key = ev.id;
  const text = element('span', 'live-tool-text', actionLine(action));
  const state = action.status === 'error' ? 'falló' : toolState(action);
  if (state) {
    const small = element('small', 'live-state', state);
    small.dataset.key = state;
    text.append(small);
  }
  line.append(badge(action), text);
  return line;
}

export class RadarLiveChat {
  /**
   * `onPick(session)` chooses its agent, `onAll()` goes back to all, `onOpen(id)` opens the whole chat
   * `onInset({ left, bottom })` tells how much of the graph is covered and `onMode(mode)` how it is shown.
   * `dock` is its place in the side panel.
   */
  constructor(root, dock, toggle, { onPick, onAll, onOpen, onInset, onMode }) {
    Object.assign(this, { root, dock, toggle, onInset, onMode, stage: root.parentElement });
    const saved = safeStorage('get', STORE_KEY);
    this.mode = saved === '0' ? 'off' : MODES[saved] ? saved : 'fixed';
    this.faded = false;
    this.newest = '';
    this.visible = false;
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
    this.buildShell({ onPick, onAll, onOpen });
    toggle.onclick = () => {
      const names = Object.keys(MODES);
      this.setMode(names[(names.indexOf(this.mode) + 1) % names.length]);
    };
    const size = new ResizeObserver(() => this.measure());
    size.observe(this.stage);
    size.observe(dock);
    this.setMode(this.mode);
  }

  buildShell({ onPick, onAll, onOpen }) {
    const head = element('header', 'live-head');
    this.title = element('strong', 'radar-clip');
    this.all = element('button', 'radar-chip', 'Ver todos');
    this.all.type = 'button';
    this.all.onclick = onAll;
    const open = element('button', 'radar-chip live-open');
    open.type = 'button';
    open.title = 'Abrir el chat completo (C)';
    open.setAttribute('aria-label', 'Abrir el chat completo');
    open.append(icon('external-link'));
    open.onclick = () => onOpen(this.filters.sessionId);
    this.undock = element('button', 'radar-chip live-open');
    this.undock.type = 'button';
    this.undock.title = 'Mostrar el chat sobre el grafo';
    this.undock.setAttribute('aria-label', this.undock.title);
    this.undock.append(icon('panel'));
    this.undock.onclick = () => this.setMode('fixed');
    head.append(this.title, this.all, open, this.undock);

    this.scroller = element('div', 'live-scroll');
    this.scroller.tabIndex = 0;
    this.scroller.setAttribute('role', 'log');
    this.scroller.setAttribute('aria-live', 'off');
    this.scroller.setAttribute('aria-label', 'Últimos mensajes de los agentes');
    this.status = element('p', 'live-status');
    this.list = element('div', 'live-list');
    this.scroller.append(this.status, this.list);
    this.scroller.addEventListener('scroll', () => this.noteScroll(), { passive: true });
    this.view = { whole: true, full: new Map(), open: new Set(), notes: new Map(), onPick };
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

  /* ---------- state ---------- */

  get on() {
    return this.mode !== 'off';
  }

  get docked() {
    return this.mode === 'panel';
  }

  setMode(mode) {
    this.mode = mode;
    safeStorage('set', STORE_KEY, mode);
    (this.docked ? this.dock : this.stage).append(this.root);
    this.root.classList.toggle('is-off', !this.on);
    this.root.classList.toggle('is-docked', this.docked);
    this.undock.classList.toggle('hidden', !this.docked);
    const names = Object.keys(MODES);
    const next = MODES[names[(names.indexOf(mode) + 1) % names.length]];
    this.toggle.dataset.mode = mode;
    this.toggle.title = `Chat en vivo: ${MODES[mode].text}. Pulsa para cambiar a: ${next.text}`;
    this.toggle.setAttribute('aria-label', this.toggle.title);
    this.toggle.querySelector('.radar-chat-mode').textContent = MODES[mode].label;
    this.onMode(mode);
    this.sync();
  }

  /** Shows the chat again and, in the `auto` mode, counts the time until it fades out. */
  wake() {
    clearTimeout(this.hideTimer);
    if (this.faded) {
      this.faded = false;
      this.root.classList.remove('is-faded');
      this.measure();
    }
    if (this.mode === 'auto' && this.visible) this.hideTimer = setTimeout(() => this.fade(), HIDE_AFTER);
  }

  fade() {
    // Never while someone reads it.
    if (!this.following || this.root.matches(':hover') || this.root.querySelector(':focus-visible')) {
      this.wake();
      return;
    }
    this.faded = true;
    this.root.classList.add('is-faded');
    this.measure();
  }

  setVisible(visible) {
    if (visible === this.visible) return;
    this.visible = visible;
    this.sync();
  }

  /** Only reads while it is on screen, so the server can rest. */
  sync() {
    const reading = this.on && this.visible;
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
    this.settledSize = '';
    this.following = true;
    this.unread = 0;
    this.newest = '';
    this.drawHead();
    if (this.on && this.visible) void this.source.load();
  }

  setFilters({ provider, workspace }) {
    if (provider === this.filters.provider && workspace.trim() === this.filters.workspace) return;
    Object.assign(this.filters, { provider, workspace: workspace.trim() });
    this.restart();
  }

  /** With an agent, only its conversation; with nothing, all. A file or a command changes nothing. */
  follow(node) {
    if (node && node.kind !== 'session') return;
    const id = node ? node.id.replace(/^sess:/, '') : '';
    if (id === (this.agent?.id || '')) return;
    this.agent = node ? { id, label: node.label } : null;
    this.filters.sessionId = this.resolve(id);
    this.restart();
  }

  resolve(id) {
    return (id && this.model.sessionOf(id)?.id) || id;
  }

  loaded() {
    this.failed = false;
    // The first answer tells the name the chat gives to a conversation of the radar.
    const id = this.resolve(this.agent?.id || '');
    if (id !== this.filters.sessionId) {
      this.filters.sessionId = id;
      this.restart();
      return;
    }
    // A reconnection reads everything again; only something new brings the chat back.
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

  /** The graph frames its cards in the room that the chat leaves free. */
  measure() {
    const width = this.stage.clientWidth;
    const narrow = width < NARROW_PX;
    this.root.classList.toggle('is-narrow', narrow && !this.docked);
    const shown = this.on && this.visible && !this.docked && !this.faded;
    if (!width) {
      if (this.docked) this.settle();
      return;
    }
    this.onInset({
      left: shown && !narrow ? this.root.offsetLeft + this.root.offsetWidth : 0,
      bottom: shown && narrow ? this.root.offsetHeight : 0,
    });
    this.settle();
  }

  /** Only a move of the reader pauses the follow, not one caused by a new size or by showing the view. */
  noteScroll() {
    const { scrollHeight, scrollTop, clientHeight } = this.scroller;
    if (!clientHeight || this.settledSize !== `${scrollHeight}x${clientHeight}`) return;
    this.following = scrollHeight - scrollTop - clientHeight < AT_END_PX;
    if (this.following) this.unread = 0;
    this.drawJump();
  }

  settle() {
    if (this.following) this.scroller.scrollTop = this.scroller.scrollHeight;
    this.settledSize = `${this.scroller.scrollHeight}x${this.scroller.clientHeight}`;
  }

  /* ---------- drawing ---------- */

  draw() {
    clearTimeout(this.drawTimer);
    this.drawTimer = null;
    if (!this.visible || !this.on) return;
    const events = this.model.events.filter((ev) => eventMatches(ev, this.model.sessions.get(ev.sessionId), this.filters));
    // While someone reads above, the start of the list stays.
    const blocks = toBlocks(events).slice(-(SHOWN + this.unread));
    this.rows.draw(blocks, this.model.sessions, this.following);
    this.complete(blocks);
    const text = this.failed
      ? 'No se pudo leer el chat. Se vuelve a intentar solo.'
      : !this.model.ready
        ? 'Leyendo las conversaciones…'
        : events.length ? '' : 'Sin mensajes en las últimas 24 horas.';
    if (this.status.textContent !== text) this.status.textContent = text;
    this.drawHead();
    this.drawJump();
    this.settle();
  }

  /** The server sends the start of a very long message; here every message is shown whole. */
  complete(blocks) {
    const shown = new Set(blocks.map((b) => b.key));
    for (const id of this.view.full.keys()) if (!shown.has(id)) this.view.full.delete(id);
    for (const id of this.asked) if (!shown.has(id)) this.asked.delete(id);
    for (const { events: [ev], role } of blocks) {
      if (!ev.isTruncated || role === 'tool_event' || this.asked.has(ev.id)) continue;
      this.asked.add(ev.id);
      api(`/api/feed/event?id=${encodeURIComponent(ev.id)}`).then(({ content }) => {
        this.view.full.set(ev.id, content);
        this.drawTimer ??= setTimeout(() => this.draw(), DRAW_EVERY);
      }, () => { /* The log no longer has it: its start stays on screen. */ });
    }
  }

  drawHead() {
    const text = this.agent ? this.agent.label || 'Un agente' : 'Chat en vivo';
    if (this.title.textContent !== text) {
      this.title.textContent = text;
      flash(this.title);
    }
    this.all.classList.toggle('hidden', !this.agent);
  }

  drawJump() {
    this.jump.classList.toggle('hidden', this.following);
    const text = this.unread ? `${this.unread} ${this.unread === 1 ? 'nuevo' : 'nuevos'}` : 'Ir al final';
    if (this.jump.dataset.text === text) return;
    this.jump.dataset.text = text;
    this.jump.replaceChildren(icon('arrow-down'), text);
  }
}
