/** Order, groups and filters of the list of conversations. No DOM here. */
import { projectName, sessionTitle } from '../radar-feed-rows.js';

export const DEFAULTS = { sort: 'recent', group: 'none', active: false, subagents: true };
export const CHOICES = { sort: ['recent', 'oldest', 'name'], group: ['none', 'date', 'project'] };

/** What was saved can come from another version, so only known values are taken. */
export function readPrefs(text) {
  const prefs = { ...DEFAULTS };
  let saved = null;
  try { saved = JSON.parse(text || 'null'); } catch { /* Not ours: the defaults stay. */ }
  if (!saved || typeof saved !== 'object') return prefs;
  for (const name of ['sort', 'group']) if (CHOICES[name].includes(saved[name])) prefs[name] = saved[name];
  for (const name of ['active', 'subagents']) if (typeof saved[name] === 'boolean') prefs[name] = saved[name];
  return prefs;
}

export const isDefault = (prefs) => Object.keys(DEFAULTS).every((name) => prefs[name] === DEFAULTS[name]);

/** Part of the last 24 hours a conversation belongs to. */
export function dateGroup(ms, now) {
  if (now - ms < 3_600_000) return 'hour';
  return new Date(ms).toDateString() === new Date(now).toDateString() ? 'today' : 'yesterday';
}

const ORDER = {
  recent: (a, b) => b.lastActivityMs - a.lastActivityMs,
  oldest: (a, b) => a.lastActivityMs - b.lastActivityMs,
  name: (a, b) => sessionTitle(a).localeCompare(sessionTitle(b), undefined, { sensitivity: 'base', numeric: true }) || ORDER.recent(a, b),
};

/**
 * Groups `{ key, sessions }` in the order they are shown; without groups there is one, with an empty key.
 * The active ones go first in every order. Among them the start of the turn decides, not the last
 * activity: with several agents writing at once, they would swap places all the time.
 */
export function arrange(sessions, prefs, { isActive, startOf = (s) => s.lastActivityMs, now }) {
  const picked = sessions.filter((s) => (!prefs.active || isActive(s)) && (prefs.subagents || !s.parentSessionId));
  const live = picked.filter(isActive);
  const starts = new Map(live.map((s) => [s, startOf(s)]));
  const byStart = { recent: (a, b) => starts.get(b) - starts.get(a), oldest: (a, b) => starts.get(a) - starts.get(b) };
  live.sort((a, b) => (byStart[prefs.sort] || ORDER[prefs.sort])(a, b) || a.id.localeCompare(b.id));
  const shown = [...live, ...picked.filter((s) => !starts.has(s)).sort(ORDER[prefs.sort])];
  if (prefs.group === 'none') return shown.length ? [{ key: '', sessions: shown }] : [];
  const groups = new Map();
  for (const s of shown) {
    const key = prefs.group === 'date' ? (starts.has(s) ? 'live' : dateGroup(s.lastActivityMs, now)) : projectName(s.workspace);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  const list = [...groups].map(([key, members]) => ({ key, sessions: members }));
  if (prefs.group === 'date') {
    const rank = ['hour', 'today', 'yesterday'];
    if (prefs.sort === 'oldest') rank.reverse();
    rank.unshift('live');
    list.sort((a, b) => rank.indexOf(a.key) - rank.indexOf(b.key));
  } else if (prefs.sort === 'name') {
    const hasLive = (group) => group.sessions.some((s) => starts.has(s));
    list.sort((a, b) => hasLive(b) - hasLive(a) || a.key.localeCompare(b.key));
  }
  return list;
}
