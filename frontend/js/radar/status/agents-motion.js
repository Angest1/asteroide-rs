/**
 * Motion of the «Agentes» tab. The list is painted in place (`radar-morph.js`); this adds what the
 * paint alone cannot say: a card that changes its place travels to it, what is under a line that
 * grew or shrank slides instead of jumping, and an agent that leaves fades out.
 */
const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
const MOVE_MS = 420;
const LEAVE_MS = 220;
const ID = 'agents-move';

const still = () => window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches || false;
const moving = (el) => el.getAnimations().find((a) => a.id === ID);

/** Where a block is seen inside its parent: its place, plus what is left of a slide still playing. */
function seenTop(el) {
  const left = moving(el) ? new DOMMatrixReadOnly(getComputedStyle(el).transform).m42 : 0;
  return el.offsetTop + left;
}

const BLOCKS = '.agent-group, .agent-sub, .agent-body > *';

/** The card goes out over the page, so the list can close the gap at once. */
function leave(card, rect, view) {
  if (rect.bottom <= view.top || rect.top >= view.bottom) return;
  const ghost = document.createElement('div');
  ghost.className = 'agent-ghost status-card';
  ghost.inert = true;
  const top = Math.max(0, view.top - rect.top);
  const bottom = Math.max(0, rect.bottom - view.bottom);
  Object.assign(ghost.style, { top: `${rect.top}px`, left: `${rect.left}px`, width: `${rect.width}px`, clipPath: `inset(${top}px 0 ${bottom}px 0)` });
  ghost.append(card);
  document.body.append(ghost);
  ghost.animate([{ opacity: 1 }, { opacity: 0, transform: 'scale(0.96)' }], { duration: LEAVE_MS, easing: 'ease-in', fill: 'forwards' });
  setTimeout(() => ghost.remove(), LEAVE_MS);
}

/** Runs `update` and slides to their new place the blocks that it moved. */
export function slideBlocks(host, update, selector) {
  if (still() || !host.offsetParent) { update(); return; }
  const before = new Map([...host.querySelectorAll(selector)].map((el) => [el, { seen: seenTop(el), place: el.offsetTop }]));
  update();
  const slides = [];
  for (const [el, from] of before) {
    // One that keeps its place goes on with the slide it had: updates come faster than a slide ends.
    if (!el.isConnected || el.offsetTop === from.place) continue;
    moving(el)?.cancel();
    slides.push([el, from.seen - el.offsetTop]);
  }
  for (const [el, by] of slides) {
    if (Math.abs(by) < 1) continue;
    // The one that goes up passes over the others.
    const zIndex = by > 0 && el.matches('.agent-group') ? 1 : 0;
    el.animate([{ transform: `translateY(${by}px)`, zIndex }, { transform: 'none', zIndex }], { id: ID, duration: MOVE_MS, easing: EASE });
  }
}

/** `update` paints the new data. */
export function moveAgents(host, update) {
  const view = host.getBoundingClientRect();
  const cards = [...host.querySelectorAll('.agent-group')].map((el) => [el, el.getBoundingClientRect()]);
  slideBlocks(host, update, BLOCKS);
  if (still()) return;
  for (const [el, rect] of cards) if (!el.isConnected) leave(el, rect, view);
}

/** What is under a fold makes room for it instead of jumping. Set once on the host of the cards. */
export function bindFolds(host) {
  host.addEventListener('click', (e) => {
    const fold = e.target.closest('summary')?.parentElement;
    if (!fold?.matches('.agent-steps, .agent-more, .status-fold')) return;
    e.preventDefault();
    slideBlocks(host, () => { fold.open = !fold.open; }, `.status-card, ${BLOCKS}`);
  });
}
