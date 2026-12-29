/** Keeps the rows of the live chat in step with their blocks without losing the place of the reader. */
import { getActiveLocale } from '../i18n.js';
import { blockVersion, buildBlock } from './radar-feed-rows.js';
import { patch } from './radar-morph.js';

const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
const still = () => window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches || false;

export class FeedRowList {
  /**
   * `make` says how a block is built and when it changed; the live chat has its own.
   * With `make.inPlace(block)` a changed row is updated instead of replaced.
   */
  constructor(scroller, list, view, make = { build: buildBlock, version: blockVersion }) {
    this.make = make;
    this.scroller = scroller;
    this.list = list;
    this.view = view;
    this.rows = new Map();
    this.moves = new Map();
  }

  /** The next drawing makes this row again. */
  forget(key) {
    const row = this.rows.get(key);
    if (row) row.version = null;
  }

  /** Rows that did not change keep their element, so an open block stays open. */
  draw(blocks, sessions, following) {
    const before = this.positions();
    for (const move of this.moves.values()) move.cancel();
    this.moves.clear();
    const anchors = following ? [] : this.visibleRows();
    const isNew = new Set();
    const rows = new Map();
    for (const block of blocks) {
      const session = sessions.get(block.sessionId);
      const version = `${getActiveLocale()}|${this.make.version(block, session, this.view)}`;
      const old = this.rows.get(block.key);
      let node = old?.node;
      if (!node || old.version !== version) {
        const wasOpen = node?.querySelector('details')?.open;
        const next = this.make.build(block, session, this.view);
        if (node && this.make.inPlace?.(block)) patch(node, next);
        else {
          if (!node) isNew.add(next);
          node = next;
          if (wasOpen) node.querySelector('details')?.setAttribute('open', '');
        }
      }
      rows.set(block.key, { node, version });
    }
    this.rows = rows;
    this.place([...rows.values()].map((row) => row.node));

    if (following) {
      this.scroller.scrollTop = this.scroller.scrollHeight;
    } else {
      const anchor = anchors.find(([key]) => rows.has(key));
      if (anchor) this.scroller.scrollTop += rows.get(anchor[0]).node.getBoundingClientRect().top - anchor[1];
    }
    if (before) this.glide(before, isNew);
  }

  /** Where each row is seen now, also in the middle of a move. Null when nothing has to move. */
  positions() {
    if (still() || !this.scroller.clientHeight) return null;
    return new Map([...this.list.children].map((row) => [row.dataset.key, row.getBoundingClientRect().top]));
  }

  /** Rows slide from where they were to their new place, and the new ones come in with them. */
  glide(before, isNew) {
    const view = this.scroller.getBoundingClientRect();
    const reads = [...this.list.children].map((row) => [row, row.getBoundingClientRect()]);
    let shift = 0;
    for (const [row, box] of reads) {
      const from = before.get(row.dataset.key);
      if (from !== undefined) shift = Math.max(-view.height, Math.min(view.height, from - box.top));
      const inSight = box.bottom > view.top && box.top < view.bottom;
      if (!inSight && (box.bottom + shift <= view.top || box.top + shift >= view.bottom)) continue;
      const start = isNew.has(row) ? shift + 14 : shift;
      if (Math.abs(start) > 0.5) {
        this.moves.set(row, row.animate([{ transform: `translateY(${start}px)` }, { transform: 'none' }], { duration: 420, easing: EASE }));
      }
      if (isNew.has(row)) row.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 420, easing: 'ease-out' });
    }
  }

  place(nodes) {
    const keep = new Set(nodes);
    for (const child of [...this.list.children]) if (!keep.has(child)) child.remove();
    nodes.forEach((node, i) => {
      if (this.list.children[i] !== node) this.list.insertBefore(node, this.list.children[i] || null);
    });
  }

  /** First rows in sight with their position, to put one of them back where it was. */
  visibleRows() {
    const top = this.scroller.getBoundingClientRect().top;
    const found = [];
    for (const row of this.list.children) {
      const box = row.getBoundingClientRect();
      if (box.bottom > top) found.push([row.dataset.key, box.top]);
      if (found.length === 12) break;
    }
    return found;
  }
}
