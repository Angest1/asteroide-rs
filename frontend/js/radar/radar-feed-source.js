/** Connection of a chat with the server: one snapshot, and then only what changes (`ADR-0006`). */
import { api } from '../api.js';
import { openAuthenticatedSse } from '../runtime-bridge.js';

export class FeedSource {
  /**
   * `query()` gives the parameters of the snapshot, `accepts(ev, session)` the events it keeps.
   * `onLoad()` runs after a snapshot, `onAdd(count)` after a change and `onFail()` when it cannot read.
   */
  constructor(model, { query, accepts, onLoad, onAdd, onFail }) {
    Object.assign(this, { model, query, accepts, onLoad, onAdd, onFail });
    this.request = 0;
    this.waiting = null;
    this.stop = null;
  }

  open() {
    if (this.stop) return;
    // Also after a reconnection: what happened in between is in the snapshot.
    this.stop = openAuthenticatedSse('/api/feed/stream', {
      onOpen: () => void this.load(),
      onEvent: (kind, data) => this.receive(kind, data),
      onError: () => {
        if (!this.model.ready) this.onFail();
      },
    });
  }

  close() {
    this.request += 1;
    this.waiting = null;
    this.stop?.();
    this.stop = null;
  }

  receive(kind, data) {
    if (kind === 'feed.resync') return void this.load();
    if (kind !== 'feed.events') return;
    const delta = JSON.parse(data);
    // What arrives during a request may be missing in its answer.
    if (this.waiting) this.waiting.push(delta);
    else this.add(delta);
  }

  add(delta) {
    this.onAdd(this.model.apply(delta, this.accepts));
  }

  async load() {
    const request = ++this.request;
    this.waiting = [];
    try {
      const snapshot = await api(`/api/feed/snapshot?${this.query()}`);
      if (request !== this.request) return;
      this.model.load(snapshot);
      const missed = this.waiting;
      this.waiting = null;
      for (const delta of missed) this.add(delta);
      this.onLoad();
    } catch {
      if (request !== this.request) return;
      this.waiting = null;
      this.onFail();
    }
  }
}
