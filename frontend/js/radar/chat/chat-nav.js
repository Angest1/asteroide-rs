/** Finding the way in one conversation: the request in sight stays on top, and a rail goes to any of them. */
import { element, icon } from '../../dom.js';
import { t } from '../../i18n.js';
import { preview } from '../radar-model.js';

const still = () => window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches || false;
const oneLine = (text) => preview(String(text || '').replace(/\s+/g, ' ').trim(), 120);

/** The request whose turn takes most of the view. `spans`: `{ top, bottom }` of each one, in order. */
export function dominant(spans, top, bottom) {
  let best = -1;
  let most = 0;
  spans.forEach((span, i) => {
    const seen = Math.min(span.bottom, bottom) - Math.max(span.top, top);
    if (seen > most + 0.5) { best = i; most = seen; }
  });
  return best;
}

export class ChatNav {
  /** `onGo` runs before a jump, so the chat stops following the end. */
  constructor(host, scroller, list, onGo) {
    Object.assign(this, { scroller, list, onGo, requests: [], sig: '' });
    this.pin = element('button', 'chat-pin hidden');
    this.pin.type = 'button';
    this.pinText = element('span', 'chat-pin-label');
    const mark = element('span', 'chat-pin-icon');
    mark.append(icon('arrow-up'));
    this.pin.append(mark, this.pinText);

    this.rail = element('nav', 'chat-rail hidden');
    this.toggle = element('button', 'chat-rail-toggle');
    this.toggle.type = 'button';
    this.toggle.setAttribute('aria-expanded', 'false');
    this.ticks = element('span', 'chat-rail-ticks');
    this.toggle.append(this.ticks);
    this.menu = element('div', 'chat-rail-menu');
    this.rail.append(this.menu, this.toggle);
    this.toggle.onclick = () => this.open(!this.rail.classList.contains('is-open'));
    this.rail.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !this.rail.classList.contains('is-open')) return;
      e.stopPropagation();
      this.open(false);
      this.toggle.focus();
    });
    this.rail.addEventListener('focusout', (e) => { if (!this.rail.contains(e.relatedTarget)) this.open(false); });
    host.append(this.pin, this.rail);
  }

  open(on) {
    this.rail.classList.toggle('is-open', on);
    this.toggle.setAttribute('aria-expanded', String(on));
  }

  /** `requests`: rows of the user, or none with several conversations at once. */
  update(requests) {
    this.requests = requests;
    const sig = requests.map((r) => r.key).join('|') + t('feed.goToRequest');
    this.rail.classList.toggle('hidden', requests.length < 2);
    if (sig !== this.sig) {
      this.sig = sig;
      this.toggle.setAttribute('aria-label', t('feed.goToRequest'));
      this.ticks.replaceChildren(...requests.map(() => element('i', 'chat-rail-tick')));
      this.menu.replaceChildren(...requests.map((r) => {
        const item = element('button', 'chat-rail-item', oneLine(r.events[0].content));
        item.type = 'button';
        item.onclick = () => { this.go(r.key); this.open(false); };
        return item;
      }));
    }
    this.sync();
  }

  rowOf(key) {
    return [...this.list.children].find((row) => row.dataset.key === key);
  }

  go(key) {
    const row = this.rowOf(key);
    if (!row) return;
    this.onGo();
    const top = this.scroller.scrollTop + row.getBoundingClientRect().top - this.scroller.getBoundingClientRect().top - 12;
    this.scroller.scrollTo({ top: Math.max(0, top), behavior: still() ? 'auto' : 'smooth' });
  }

  /** After a scroll or a drawing: which request is in sight, and whether its bubble left the view. */
  sync() {
    const nodes = this.requests.map((r) => this.rowOf(r.key));
    const shown = nodes.length && nodes.every(Boolean) && this.scroller.clientHeight;
    let at = -1;
    let away = false;
    if (shown) {
      const view = this.scroller.getBoundingClientRect();
      const boxes = nodes.map((n) => n.getBoundingClientRect());
      const end = this.list.getBoundingClientRect().bottom;
      at = dominant(boxes.map((b, i) => ({ top: b.top, bottom: boxes[i + 1]?.top ?? end })), view.top, view.bottom);
      away = at >= 0 && boxes[at].bottom <= view.top + 4;
      this.pin.style.top = `${this.scroller.offsetTop}px`;
      this.rail.style.top = `${this.scroller.offsetTop + this.scroller.clientHeight / 2}px`;
    }
    this.pin.classList.toggle('hidden', !away);
    if (away) {
      const { key, events } = this.requests[at];
      this.pinText.textContent = oneLine(events[0].content);
      this.pin.title = t('feed.backToRequest');
      this.pin.onclick = () => this.go(key);
    }
    [...this.ticks.children].forEach((tick, i) => tick.classList.toggle('active', i === at));
    [...this.menu.children].forEach((item, i) => {
      item.classList.toggle('active', i === at);
      if (i === at) item.setAttribute('aria-current', 'true');
      else item.removeAttribute('aria-current');
    });
  }
}
