/**
 * Data of the live chat: what arrives from the server, in order, and how it is grouped on screen.
 * No DOM here.
 */
export const FIRST_LOAD = 400;
export const MAX_EVENTS = 1000;

const before = (a, b) => a.timestamp - b.timestamp || a.seq - b.seq;

export class FeedModel {
  constructor() {
    this.sessions = new Map();
    this.events = [];
    this.sources = [];
    this.ready = false;
  }

  load(snapshot) {
    this.ready = snapshot.ready;
    this.sources = snapshot.sources || [];
    // The model comes with the messages, and a snapshot of one conversation has none of the others.
    this.sessions = new Map(snapshot.sessions.map((s) => [s.id, { model: this.sessions.get(s.id)?.model, ...s }]));
    this.events = [...snapshot.events].sort(before);
    for (const ev of this.events) this.remember(ev);
  }

  /** The feed sends the model per message; the last one is the model of the conversation. */
  remember(ev) {
    const session = ev.metadata?.model && this.sessions.get(ev.sessionId);
    if (session) session.model = ev.metadata.model;
  }

  /** Adds or replaces what changed and returns how many of the accepted events are new. */
  apply(delta, accepts) {
    for (const s of delta.sessions) this.sessions.set(s.id, { model: this.sessions.get(s.id)?.model, ...s });
    let added = 0;
    for (const ev of delta.events) {
      const at = this.events.findIndex((e) => e.id === ev.id);
      const wanted = accepts(ev, this.sessions.get(ev.sessionId));
      if (at >= 0) this.events.splice(at, 1);
      else if (wanted) added += 1;
      if (wanted) this.events.push(ev);
      this.remember(ev);
    }
    this.events.sort(before);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    return added;
  }

  sessionOf(radarId) {
    return [...this.sessions.values()].find((s) => s.id === radarId)
      || [...this.sessions.values()].find((s) => s.radarSessionId === radarId);
  }
}

const pathKey = (path) => String(path || '').replaceAll('\\', '/').toLowerCase();

export function sessionMatches(session, { provider, apiProvider, workspace }) {
  if (!session) return false;
  return (!provider || session.provider === provider)
    && (!apiProvider || session.apiProvider === apiProvider)
    && (!workspace || pathKey(session.workspace).includes(pathKey(workspace.trim())));
}

export function eventMatches(ev, session, filters) {
  if (!filters.thoughts && ev.role === 'thinking_summary') return false;
  if (!filters.tools && ev.role === 'tool_event') return false;
  if (filters.sessionId && ev.sessionId !== filters.sessionId) return false;
  return sessionMatches(session, filters);
}

const minuteOf = (ev) => Math.floor(ev.timestamp / 60_000);

/**
 * Blocks to draw: one per message, and one for each run of tool calls. `pause` marks the ones of
 * another minute than the message before: a card shows one time, so all it holds is of that time.
 */
export function toBlocks(events) {
  const blocks = [];
  let last = null;
  for (const ev of events) {
    const pause = Boolean(last) && minuteOf(ev) !== minuteOf(last);
    const head = !last || last.sessionId !== ev.sessionId || pause;
    const block = blocks[blocks.length - 1];
    if (!head && ev.role === 'tool_event' && block.role === 'tool_event') block.events.push(ev);
    else blocks.push({ key: ev.id, role: ev.role, sessionId: ev.sessionId, events: [ev], pause });
    last = ev;
  }
  return blocks;
}
