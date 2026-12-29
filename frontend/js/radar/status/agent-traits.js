/** What tells two agents of the same provider apart: each session wears its own accessory. */

/** Pixels of each accessory: `a` main colour, `b` second colour. The last row rests on the logo. */
export const TRAITS = {
  crown: { a: '#fbbf24', b: '#ef4444', rows: ['a...a...a', 'aa.aaa.aa', 'aaabaabaa', 'aaaaaaaaa'] },
  cap: { a: '#ef4444', b: '#fecaca', rows: ['..aaaaa....', '.aaabaaa...', '.aaaaaaaaaa'] },
  tophat: { a: '#64748b', b: '#f472b6', rows: ['..aaaaa..', '..aaaaa..', '..bbbbb..', 'aaaaaaaaa'] },
  party: { a: '#a78bfa', b: '#fde047', rows: ['....b....', '...aaa...', '..ababa..', '.aabaaba.'] },
  beanie: { a: '#22c55e', b: '#dcfce7', rows: ['....b....', '..aaaaa..', '.aaaaaaa.', '.bbbbbbb.'] },
  bow: { a: '#f472b6', b: '#be185d', rows: ['aa.....aa', 'aaaabaaaa', 'aaaabaaaa', 'aa.....aa'] },
  halo: { a: '#fde68a', b: '#f59e0b', rows: ['.aaaaaaa.', 'a.......a', '.bbbbbbb.', '.........'] },
  sprout: { a: '#4ade80', b: '#15803d', rows: ['.aa...aa.', '.aaa.aaa.', '...aba...', '....b....'] },
  grad: { a: '#38bdf8', b: '#fbbf24', rows: ['....a....', '..aaaaa..', 'aaaaaaaaa', '.aaaaa..b'] },
};
/** Only for an agent that another one launched. */
export const HELPER = { a: '#facc15', b: '#ca8a04', rows: ['...aba...', '..aabaa..', '.aaabaaa.', 'bbbbbbbbb'] };

/** Every accessory by its name, the one of the helpers included. */
export const TRAIT_ART = { ...TRAITS, helper: HELPER };

const NAMES = Object.keys(TRAITS);
const given = new Map();

function hash(text) {
  let h = 0;
  for (const c of text) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h;
}

/**
 * Accessory of each session. It stays the same while the page is open, and two agents of one
 * provider on screen only share it when there are more agents than accessories.
 */
export function assignTraits(sessions, memory = given) {
  const taken = new Map();
  const of = (s) => taken.get(s.provider) || taken.set(s.provider, new Set()).get(s.provider);
  const own = sessions.filter((s) => s.origin !== 'subagent').sort((a, b) => a.startedAtMs - b.startedAtMs || a.id.localeCompare(b.id));
  for (const s of own) if (memory.has(s.id)) of(s).add(memory.get(s.id));
  for (const s of own) {
    if (memory.has(s.id)) continue;
    const from = hash(s.id) % NAMES.length;
    const order = NAMES.map((_, i) => NAMES[(from + i) % NAMES.length]);
    const name = order.find((n) => !of(s).has(n)) || order[0];
    memory.set(s.id, name);
    of(s).add(name);
  }
  return new Map(sessions.map((s) => [s.id, s.origin === 'subagent' ? 'helper' : memory.get(s.id)]));
}

/** Accessory of one session anywhere in the app: the one it already wears, or a steady one if it is an old session. */
export function traitOf(sessionId, provider, helper = false) {
  if (helper) return 'helper';
  const id = String(sessionId || '').replace(/^sess:/, '');
  return given.get(id) || NAMES[hash(id || provider || '') % NAMES.length];
}
