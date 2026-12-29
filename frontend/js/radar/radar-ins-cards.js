/** Cards of the side panel: one for each type of item, with the rest of a long list behind a button. */
import { element } from '../dom.js';
import { t } from '../i18n.js';
import { actionIcon } from './radar-icons.js';

/** Every item needs its own key so it is kept between updates. */
export function unique(nodes) {
  const seen = new Map();
  for (const node of nodes) {
    if (node.nodeType !== 1) continue;
    const key = node.dataset.key || `${node.tagName}.${node.className}:${node.tagName === 'H3' ? node.textContent.replace(/\(\d+\)/, '') : ''}`;
    const n = seen.get(key) || 0;
    seen.set(key, n + 1);
    node.dataset.key = n ? `${key}#${n}` : key;
  }
  return nodes;
}

/** Titles whose whole list is open. */
const expanded = new Set();

export function forgetExpanded() {
  expanded.clear();
}

/** One card for each title with what follows it, and one for what comes before the first. */
export function toCards(nodes) {
  const cards = [];
  for (const node of nodes) {
    if (!cards.length || node.classList?.contains('radar-section-title')) {
      const card = element('section', 'radar-ins-card');
      card.dataset.key = `card:${node.dataset?.section || 'top'}`;
      cards.push(card);
    }
    cards[cards.length - 1].append(node);
  }
  for (const card of cards) unique([...card.childNodes]);
  return cards;
}

/** Title and items of a type, with a button for the rest when there are many. */
export function listSection(out, { iconName, title, items, max, redraw }) {
  if (!items.length) return;
  const open = expanded.has(title);
  out.append(titled(iconName, `${title} (${items.length})`));
  for (const make of open ? items : items.slice(0, max)) out.append(make());
  if (items.length <= max) return;
  const more = element('button', 'radar-chip radar-ins-more', open ? t('common.showLess') : t('common.showAll', { count: items.length }));
  more.type = 'button';
  more.dataset.key = 'more';
  more.setAttribute('aria-expanded', String(open));
  more.onclick = () => {
    if (open) expanded.delete(title);
    else expanded.add(title);
    redraw();
  };
  out.append(more);
}

const EVENT_TYPES = [
  { id: 'commands', iconName: 'terminal', is: (ev) => Boolean(ev.commandSummary) },
  { id: 'files', iconName: 'file', is: (ev) => Boolean(ev.targetPath) },
  { id: 'requests', iconName: 'message', is: (ev) => ['session_started', 'turn_completed'].includes(ev.kind) },
  { id: 'tools', iconName: 'wrench', is: () => true },
];

/** The activity, one section for each type. `skip` has ids of types, not their translated titles. */
export function eventSections(out, events, { row, max, skip = [], redraw }) {
  const byType = new Map(EVENT_TYPES.map((type) => [type, []]));
  for (const ev of events) byType.get(EVENT_TYPES.find((type) => type.is(ev))).push(() => row(ev));
  for (const [type, items] of byType) {
    if (!skip.includes(type.id)) listSection(out, { iconName: type.iconName, title: t(`detail.${type.id}`), items, max, redraw });
  }
}

export function titled(name, text) {
  const h = element('h3', 'radar-section-title');
  h.dataset.section = text.replace(/ \(\d+\)$/, '');
  h.append(actionIcon(name), text);
  return h;
}
