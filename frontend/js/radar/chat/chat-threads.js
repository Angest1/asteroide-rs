/**
 * What ties the bubbles of one conversation, and those of the agents it launched, in the chat of the
 * left panel (`D-080`, `D-087`..`D-090`).
 */
const LAST_ACTIONS = 3;

/** The conversation that started the task. Its messages may not be here. */
export function rootOf(id, sessions) {
  const path = [id];
  for (;;) {
    const parent = sessions.get(path.at(-1))?.parentSessionId;
    if (!parent) return path.at(-1);
    // Two logs that name each other: any of them, but the same one for both.
    if (path.includes(parent)) return path.slice(path.indexOf(parent)).sort()[0];
    path.push(parent);
  }
}

/**
 * Adds to each block of a mixed chat how it is tied to the others:
 * `joined`, it goes on right under the one above;
 * `resumes`, it goes on after a pause or after one of its own subagents. With the card of another task
 * right above it is a normal card: nothing in sight says what it would go on with;
 * `nested`, it is of a subagent and hangs from the card of its task right above. Under the card of any
 * other task it would look like a part of it;
 * `speaker`, the one above is not of the same voice (the user or the agent).
 */
export function tie(blocks, sessions) {
  const seen = new Set();
  let above = null;
  return blocks.map((block) => {
    const joined = Boolean(above) && above.sessionId === block.sessionId && !block.pause;
    const root = rootOf(block.sessionId, sessions);
    const sameTask = Boolean(above) && above.root === root;
    const tied = {
      ...block,
      joined,
      resumes: !joined && seen.has(block.sessionId) && sameTask,
      nested: joined ? above.nested : sameTask && block.sessionId !== root,
      speaker: !joined || (above.role === 'user') !== (block.role === 'user'),
      root,
    };
    seen.add(block.sessionId);
    above = tied;
    return tied;
  });
}

/**
 * Splits a run of actions in the ones that are folded and the ones in sight. One that still works
 * is never folded, and a single one is not worth a line that hides it.
 */
export function splitRun(events) {
  const ended = (ev) => !['running', 'background'].includes(ev.metadata?.tool?.status) || Boolean(ev.metadata.tool.endedAtMs);
  const earlier = events.slice(0, -LAST_ACTIONS).filter(ended);
  if (earlier.length < 2) return { earlier: [], shown: events };
  const folded = new Set(earlier);
  return { earlier, shown: events.filter((ev) => !folded.has(ev)) };
}

/** Marks a node as part of a task. Its rail has the color of its provider, the same as in the
 * rest of the app: both tones, for the bubble stays when the theme changes. */
export function paintThread(node, root, tones) {
  node.dataset.thread = root;
  node.style.setProperty('--thread-dark', tones.dark);
  node.style.setProperty('--thread-light', tones.light);
}

/** Lights up the whole task of the bubble under the pointer or with the focus. Returns how to repaint it. */
export function bindThreadHover(list) {
  let hot = '';
  const paint = () => {
    for (const row of list.children) row.classList.toggle('is-hot', Boolean(hot) && row.dataset.thread === hot);
  };
  const follow = (e) => {
    const root = e.target.closest?.('[data-thread]')?.dataset.thread || '';
    if (root === hot) return;
    hot = root;
    paint();
  };
  const leave = () => { hot = ''; paint(); };
  list.addEventListener('pointerover', follow, { passive: true });
  list.addEventListener('focusin', follow);
  list.addEventListener('pointerleave', leave);
  list.addEventListener('focusout', leave);
  return paint;
}
