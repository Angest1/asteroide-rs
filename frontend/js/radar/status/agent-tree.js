/** Who launched whom in the «Agentes» tab (`D-083`..`D-086`). No DOM here. */

import { rootOf } from '../chat/chat-threads.js';

/**
 * Groups `{ root, working, finished }` in the order of the tab. `recent` are the agents of the tab and
 * `sessions` all the known ones. A group goes by its root, so it does not jump at each launch, and
 * goes up when any of its agents needs a person. Every level under the root is one list.
 */
export function agentTree(recent, sessions, needsYou) {
  const known = new Map(sessions.map((s) => [s.id, s]));
  // A parent that the radar does not know could not have a card.
  const launched = new Map(sessions.filter((s) => known.has(s.parentSessionId)).map((s) => [s.id, s]));
  const rootFor = (s) => known.get(rootOf(s.id, launched)) || s;
  const groups = new Map();
  for (const s of recent) {
    const root = rootFor(s);
    if (!groups.has(root.id)) groups.set(root.id, { root, working: [], finished: [] });
  }
  for (const s of known.values()) {
    const root = rootFor(s);
    const group = groups.get(root.id);
    if (group && s !== root) (s.active ? group.working : group.finished).push(s);
  }
  for (const { working, finished } of groups.values()) {
    working.sort((a, b) => needsYou(b) - needsYou(a) || a.startedAtMs - b.startedAtMs || a.id.localeCompare(b.id));
    finished.sort((a, b) => b.lastSeenMs - a.lastSeenMs || a.id.localeCompare(b.id));
  }
  const waits = (g) => [g.root, ...g.working].some(needsYou);
  const active = (g) => Boolean(g.root.active || g.working.length);
  return [...groups.values()].sort((a, b) => waits(b) - waits(a) || active(b) - active(a)
    || (active(a) ? b.root.startedAtMs - a.root.startedAtMs : b.root.lastSeenMs - a.root.lastSeenMs)
    || a.root.id.localeCompare(b.root.id));
}
