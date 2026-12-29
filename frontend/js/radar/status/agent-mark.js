/** The character of an agent at the size of an icon, for the rows and cards that name one. */
import { S } from '../../state.js';
import { traitOf } from './agent-traits.js';
import { mascot, mascotPhase, mascotProp } from './mascot.js';

const known = (id) => S.radarSnapshot?.sessions?.find((s) => s.id === id);

/**
 * `live`: it moves and shows what the agent does now. Without it (messages already written, of
 * which there can be hundreds) it stays still and keeps only what tells one agent from another.
 */
export function agentMark(sessionId, provider, { live = false, helper = false } = {}) {
  const id = String(sessionId || '').replace(/^sess:/, '');
  const s = known(id);
  const box = mascot(provider, s?.phase, live ? Boolean(s?.active) : true, traitOf(id, provider, helper || s?.origin === 'subagent'));
  box.classList.add('is-mini');
  if (live) box.dataset.agent = id;
  else box.classList.add('is-still');
  return box;
}

/** Puts the live marks of the page in the phase of a new snapshot, also in views that did not paint again. */
export function syncMarks(sessions) {
  const now = new Map(sessions.map((s) => [s.id, s]));
  for (const box of document.querySelectorAll('.mascot[data-agent]')) {
    const s = now.get(box.dataset.agent);
    const phase = mascotPhase(s?.phase, Boolean(s?.active));
    if (box.dataset.phase === phase) continue;
    box.dataset.phase = phase;
    box.querySelector('.mascot-prop')?.replaceWith(mascotProp(phase));
  }
}
