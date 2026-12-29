/**
 * Body of the right panel for what is alive (an agent, a project, a command). The radar sends news
 * several times per second, so it is built once and then only what changed is touched: it never
 * goes blank, never plays its entrance again and keeps its scroll and what the user opened.
 */
import { element } from '../dom.js';
import { t } from '../i18n.js';
import { morph } from './radar-morph.js';

export class LivePane {
  constructor(entry, body) {
    this.entry = entry;
    this.gone = false;
    this.sections = new Map();
    this.root = element('div', 'rrd-scroll rrd-body-enter');
    this.facts = element('div', 'rrd-live');
    this.root.append(this.facts);
    body.replaceChildren(this.root);
  }

  /** What the snapshot already says. */
  paint(nodes) {
    morph(this.facts, nodes);
  }

  /**
   * A list that has to be asked for. `rows(data)` gives its nodes and none hides the section.
   * `failed` is said only if it never loaded: later on, what was read stays. News that come while
   * it is asking are joined in one more question. `whole` skips the work when the answer is the same.
   */
  async follow(key, { head, ask, rows, failed = '', whole = false }) {
    let sec = this.sections.get(key);
    if (!sec) {
      sec = { host: element('div', 'rrd-section'), busy: false, again: false, last: null };
      sec.host.append(head(), element('div', 'muted', t('common.loading')));
      this.sections.set(key, sec);
      this.root.append(sec.host);
    }
    if (sec.busy) { sec.again = true; return; }
    sec.busy = true;
    do {
      sec.again = false;
      let nodes = null;
      try {
        const data = await ask();
        const sig = whole ? JSON.stringify(data) : '';
        if (this.gone) return;
        if (!whole || sig !== sec.last) nodes = rows(data);
        sec.last = sig;
      } catch {
        if (this.gone) return;
        if (sec.last === null) nodes = failed ? [element('p', 'muted', failed)] : [];
      }
      if (nodes) {
        sec.host.classList.toggle('hidden', !nodes.length);
        morph(sec.host, [head(), ...nodes]);
      }
    } while (sec.again);
    sec.busy = false;
  }
}

/** Head of a section of the panel. */
export function sectionHead(iconNode, text) {
  const head = element('div', 'rrd-section-head');
  head.append(iconNode, text);
  return head;
}
