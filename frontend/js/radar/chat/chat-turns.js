/**
 * Turns of the live chat: a request of the user and all that the agent did to answer it. No DOM here.
 */
const EDITS = new Set(['edit', 'write', 'delete']);
export const isEdit = (ev) => EDITS.has(ev.metadata?.tool?.action) && Boolean(ev.metadata.tool.target);

/** One unit per request, in the order each conversation wrote them. */
function toUnits(events) {
  const units = [];
  const current = new Map();
  for (const ev of events) {
    let unit = current.get(ev.sessionId);
    // Several messages in a row are one request.
    if (!unit || (ev.role === 'user' && unit.events.length)) {
      unit = { sessionId: ev.sessionId, users: [], events: [], startedAt: ev.timestamp, endedAt: ev.timestamp, live: false };
      current.set(ev.sessionId, unit);
      units.push(unit);
    }
    (ev.role === 'user' ? unit.users : unit.events).push(ev);
    unit.endedAt = Math.max(unit.endedAt, ev.metadata?.tool?.endedAtMs || 0, ev.timestamp);
  }
  return { units, last: current };
}

/**
 * Turns to draw, oldest first. A turn stays whole although other agents write meanwhile: the finished
 * ones go by their end and the ones in progress stay last, by their start, so they do not swap places.
 * One that already answered but left commands working is also in progress: `background` lists them.
 */
export function toTurns(events, { isLive = () => false, backgroundOf = () => [], rootOf = null } = {}) {
  const { units, last } = toUnits(events);
  for (const [id, unit] of last) Object.assign(unit, { live: isLive(id), background: backgroundOf(id) });
  const open = (unit) => unit.live || Boolean(unit.background?.length);
  units.sort((a, b) => open(a) - open(b) || (open(a) ? a.startedAt - b.startedAt : a.endedAt - b.endedAt));
  if (!rootOf) return units;
  // As a tree: each conversation with its subagents right after it.
  const groups = new Map();
  for (const unit of units) {
    const root = rootOf(unit.sessionId);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(unit);
  }
  return [...groups].flatMap(([root, group]) => [
    ...group.filter((u) => u.sessionId === root),
    ...group.filter((u) => u.sessionId !== root),
  ]);
}

/**
 * Rows of the turns: one per message of the user and one for the work of the agent. When the request
 * is older than what was read, nobody knows when the turn started, so `startedAt` is 0.
 */
export function toRows(units) {
  return units.flatMap((unit) => {
    const { sessionId, users, events, live, startedAt, endedAt, background = [] } = unit;
    const rows = users.map((ev) => ({ key: ev.id, role: 'user', sessionId, events: [ev] }));
    if (events.length || live || background.length) rows.push({ key: `turn:${(users[0] || events[0]).id}`, role: 'turn', sessionId, events, live, background, startedAt: users.length ? startedAt : 0, endedAt });
    return rows;
  });
}

const KIND = { assistant: 'text', thinking_summary: 'thought', tool_event: 'action' };

/** Steps of a turn in order. Actions in a row are one group, with the thoughts between them. */
export function toSteps(events) {
  const steps = [];
  for (const ev of events) {
    const kind = KIND[ev.role] || 'note';
    const last = steps[steps.length - 1];
    if (last?.kind === 'group' && (kind === 'action' || kind === 'thought')) last.events.push(ev);
    else steps.push({ kind: kind === 'action' ? 'group' : kind, key: ev.id, events: [ev] });
  }
  return steps;
}

/** How many steps a finished turn folds: all that comes before its final answer. */
export function foldedSteps(steps, live) {
  if (live) return 0;
  return Math.max(0, steps.findLastIndex((step) => step.kind === 'text'));
}

/** What a run of events holds. */
export function countWork(events) {
  const out = { files: 0, commands: 0, actions: 0, thoughts: 0, failed: 0 };
  const files = new Set();
  for (const ev of events) {
    if (ev.role === 'thinking_summary') out.thoughts += 1;
    if (ev.role !== 'tool_event') continue;
    const tool = ev.metadata?.tool || {};
    if (tool.status === 'error') out.failed += 1;
    if (isEdit(ev)) files.add(tool.target);
    else if (tool.command) out.commands += 1;
    else out.actions += 1;
  }
  out.files = files.size;
  return out;
}
