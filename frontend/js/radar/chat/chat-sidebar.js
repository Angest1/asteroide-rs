/** List of conversations with its order and filters. */
import { element, icon, safeStorage } from '../../dom.js';
import { modelChip } from '../../format.js';
import { t } from '../../i18n.js';
import { agentMark } from '../status/agent-mark.js';
import { providerMeta } from '../radar-graph.js';
import { ago } from '../radar-model.js';
import { morph } from '../radar-morph.js';
import { apiLabel, projectName, sessionTitle } from '../radar-feed-rows.js';
import { arrange, CHOICES, DEFAULTS, isDefault, readPrefs } from './chat-order.js';

const STORE_KEY = 'asteroide.feed.order';

function sessionButton(session, { selected, state, onPick }) {
  const { active, working, background } = state;
  const btn = element('button', `feed-session${selected ? ' selected' : ''}${active ? '' : ' is-idle'}`);
  btn.type = 'button';
  btn.dataset.key = session.id;
  btn.setAttribute('aria-pressed', String(selected));
  const facts = [
    active ? (working || !background) && t('common.live') : ago(session.lastActivityMs),
    active && background > 0 && t('feed.backgroundCount', { count: background }),
    session.parentSessionId && t('feed.subagentBranch'),
    session.apiProvider && apiLabel(session.apiProvider),
    projectName(session.workspace),
  ];
  const text = element('span', 'feed-session-text');
  text.append(element('strong', 'radar-clip', sessionTitle(session)), element('small', 'muted radar-clip', facts.filter(Boolean).join(' · ')));
  const chip = modelChip(session.model);
  if (chip) text.append(chip);
  btn.append(agentMark(session.radarSessionId || session.id, session.provider, { live: true, helper: Boolean(session.parentSessionId) }), text);
  btn.title = `${providerMeta(session.provider).label}: ${sessionTitle(session)}`;
  btn.onclick = () => onPick(session.id);
  return btn;
}

export class ChatSidebar {
  /** `stateOf(session)`: whether it is active, works itself, and how many commands it left working. */
  constructor(root, { onPick, stateOf, startOf }) {
    Object.assign(this, { root, onPick, stateOf, startOf, last: null });
    this.prefs = readPrefs(safeStorage('get', STORE_KEY));
    this.head = element('div', 'feed-side-head');
    this.menu = element('div', 'feed-order-menu hidden');
    this.menu.id = 'radar-feed-order';
    this.menu.setAttribute('role', 'menu');
    this.list = element('div', 'feed-side-list');
    root.append(this.head, this.menu, this.list);
    this.menu.addEventListener('keydown', (e) => this.onKey(e));
    this.menu.addEventListener('focusout', (e) => {
      if (e.relatedTarget && !this.menu.contains(e.relatedTarget) && !e.relatedTarget.closest('.feed-order-btn')) this.toggleMenu(false);
    });
    document.addEventListener('pointerdown', (e) => {
      if (this.isOpen && !this.menu.contains(e.target) && !e.target.closest?.('.feed-order-btn')) this.toggleMenu(false);
    });
  }

  get isOpen() { return !this.menu.classList.contains('hidden'); }

  toggleMenu(open) {
    if (open === this.isOpen) return;
    this.menu.classList.toggle('hidden', !open);
    this.draw(this.last);
    if (open) (this.menu.querySelector('[aria-checked="true"]') || this.menu.querySelector('button')).focus();
  }

  onKey(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      this.toggleMenu(false);
      this.head.querySelector('.feed-order-btn').focus();
      return;
    }
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!step && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const items = [...this.menu.querySelectorAll('button')];
    const at = items.indexOf(document.activeElement);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (at + step + items.length) % items.length;
    items[next].focus();
  }

  set(change) {
    Object.assign(this.prefs, change);
    safeStorage('set', STORE_KEY, JSON.stringify(this.prefs));
    this.draw(this.last);
  }

  item(role, key, label, checked, onPick) {
    const btn = element('button', 'feed-order-item');
    btn.type = 'button';
    btn.dataset.key = key;
    btn.setAttribute('role', role);
    btn.setAttribute('aria-checked', String(checked));
    btn.append(icon('check'), element('span', '', label));
    btn.onclick = onPick;
    return btn;
  }

  drawMenu() {
    const nodes = [];
    for (const name of ['sort', 'group']) {
      const group = element('div', 'feed-order-group');
      group.dataset.key = name;
      group.setAttribute('role', 'group');
      group.setAttribute('aria-label', t(`feed.order.${name}`));
      group.append(element('small', 'feed-order-label', t(`feed.order.${name}`)));
      for (const value of CHOICES[name]) {
        group.append(this.item('menuitemradio', value, t(`feed.order.${name}_${value}`), this.prefs[name] === value, () => this.set({ [name]: value })));
      }
      nodes.push(group);
    }
    const show = element('div', 'feed-order-group');
    show.dataset.key = 'show';
    show.setAttribute('role', 'group');
    show.setAttribute('aria-label', t('feed.showWhat'));
    show.append(
      element('small', 'feed-order-label', t('feed.showWhat')),
      this.item('menuitemcheckbox', 'active', t('feed.order.active'), this.prefs.active, () => this.set({ active: !this.prefs.active })),
      this.item('menuitemcheckbox', 'subagents', t('feed.order.subagents'), this.prefs.subagents, () => this.set({ subagents: !this.prefs.subagents })),
    );
    nodes.push(show);
    if (!isDefault(this.prefs)) {
      const reset = element('button', 'feed-order-reset', t('feed.order.reset'));
      reset.type = 'button';
      reset.dataset.key = 'reset';
      reset.setAttribute('role', 'menuitem');
      reset.onclick = () => {
        this.set(DEFAULTS);
        this.menu.querySelector('button').focus();
      };
      nodes.push(reset);
    }
    morph(this.menu, nodes);
  }

  draw(data) {
    if (!data) return;
    this.last = data;
    const { sessions, selected, missing } = data;
    const all = element('button', `feed-session${selected ? '' : ' selected'}`);
    all.type = 'button';
    all.dataset.key = 'all';
    all.setAttribute('aria-pressed', String(!selected));
    all.append(icon('messages'), element('strong', '', t('feed.allCount', { count: sessions.length })));
    all.onclick = () => this.onPick('');
    const filter = element('button', `feed-order-btn${isDefault(this.prefs) ? '' : ' is-changed'}`);
    filter.type = 'button';
    filter.dataset.key = 'order';
    filter.title = isDefault(this.prefs) ? t('feed.order.title') : t('feed.order.titleChanged');
    filter.setAttribute('aria-label', filter.title);
    filter.setAttribute('aria-haspopup', 'menu');
    filter.setAttribute('aria-expanded', String(this.isOpen));
    filter.setAttribute('aria-controls', this.menu.id);
    filter.append(icon('filter'));
    filter.onclick = () => this.toggleMenu(!this.isOpen);
    morph(this.head, [all, filter]);
    if (this.isOpen) this.drawMenu();

    const nodes = [];
    for (const group of arrange(sessions, this.prefs, { isActive: (s) => this.stateOf(s).active, startOf: this.startOf, now: Date.now() })) {
      if (group.key) {
        const label = this.prefs.group === 'date' ? t(`feed.order.${group.key}`) : group.key;
        const title = element('h3', 'feed-side-group', label);
        title.dataset.key = `group:${group.key}`;
        nodes.push(title);
      }
      for (const s of group.sessions) {
        nodes.push(sessionButton(s, { selected: s.id === selected, state: this.stateOf(s), onPick: this.onPick }));
      }
    }
    if (!nodes.length && sessions.length) {
      const none = element('p', 'feed-missing', t('feed.order.nothing'));
      none.dataset.key = 'nothing';
      nodes.push(none);
    }
    if (missing.length) {
      const note = element('p', 'feed-missing', t('feed.noHistory', { names: missing.join(', ') }));
      note.dataset.key = 'missing';
      nodes.push(note);
    }
    morph(this.list, nodes);
  }
}
