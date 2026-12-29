/** The text an agent has just written comes in as if it was typed; what was already there does not. */
const EVERY = 40;
const still = () => window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches || false;

export class Typing {
  /** `typed`: letters shown of each text in progress. `lengthOf(id)` gives its size now. */
  constructor(typed, lengthOf, draw) {
    Object.assign(this, { typed, lengthOf, draw, seen: null, timer: null });
  }

  reset() {
    this.stop();
    this.seen = null;
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    this.typed.clear();
  }

  note(rows, following) {
    const first = !this.seen;
    this.seen ??= new Set();
    for (const row of rows) {
      for (const ev of row.events) {
        if (ev.role !== 'assistant' || this.seen.has(ev.id)) continue;
        this.seen.add(ev.id);
        if (!first && following && ev === row.events[row.events.length - 1] && !still()) this.typed.set(ev.id, 0);
      }
    }
    if (this.typed.size) this.timer ??= setInterval(() => this.step(), EVERY);
  }

  step() {
    for (const [id, count] of this.typed) {
      const length = this.lengthOf(id);
      const next = count + Math.max(4, Math.ceil(length / 30));
      if (next >= length) this.typed.delete(id);
      else this.typed.set(id, next);
    }
    if (!this.typed.size) this.stop();
    this.draw();
  }
}
