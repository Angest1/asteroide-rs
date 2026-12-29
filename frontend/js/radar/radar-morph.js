/**
 * Updates a list of the DOM in place instead of replacing it, so updates animate and never blink.
 * Items are matched by `data-key`; the rest, by position and tag. Handlers must be set as
 * properties (`onclick`, `onkeydown`), so a kept node gets the ones of the new render.
 * `data-flash` marks an element whose text lights up when it changes.
 */
const still = () => window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches || false;
const MOTION_CLASSES = ['is-entering', 'is-flash'];

/** Restarts the highlight of an element. */
export function flash(el) {
  if (still()) return;
  el.classList.remove('is-flash');
  void el.offsetWidth;
  el.classList.add('is-flash');
}

function keyOf(node) {
  return node.nodeType === 1 ? node.dataset.key || null : null;
}

function patchAttributes(old, next) {
  const kept = MOTION_CLASSES.filter((name) => old.classList.contains(name));
  for (const { name, value } of [...next.attributes]) {
    if (old.getAttribute(name) !== value) old.setAttribute(name, value);
  }
  for (const { name } of [...old.attributes]) {
    // A disclosure keeps being open after an update, unless its view decides it (`data-controlled`).
    if (!next.hasAttribute(name) && (name !== 'open' || next.hasAttribute('data-controlled'))) old.removeAttribute(name);
  }
  if (kept.length) old.classList.add(...kept);
  old.onclick = next.onclick;
  old.onkeydown = next.onkeydown;
}

/** Turns one element into another without replacing it. */
export function patch(old, next) {
  if (old.nodeType !== 1) {
    if (old.nodeValue === next.nodeValue) return false;
    old.nodeValue = next.nodeValue;
    return true;
  }
  patchAttributes(old, next);
  const changed = patchChildren(old, [...next.childNodes]);
  if (changed && old.hasAttribute('data-flash')) flash(old);
  return changed;
}

/** A node that only changes its place keeps its scroll and does not play its animations again. */
function place(host, node, before) {
  if (host.moveBefore && host.isConnected && node.parentNode === host) host.moveBefore(node, before);
  else host.insertBefore(node, before);
}

function patchChildren(host, nodes) {
  const old = [...host.childNodes];
  const keyed = new Map();
  // The same key can come twice: each one is matched in turn, or the second would be made again on every update.
  for (const node of old) {
    const key = keyOf(node);
    if (key) keyed.set(key, [...(keyed.get(key) || []), node]);
  }
  const used = new Set();
  // First out what is gone: otherwise all that follows would be put in again, and would blink.
  const wanted = new Set(nodes.map(keyOf));
  for (const [key, same] of keyed) if (!wanted.has(key)) for (const node of same) node.remove();
  let changed = host.childNodes.length !== old.length;

  nodes.forEach((next, index) => {
    const key = keyOf(next);
    let match = key ? keyed.get(key)?.shift() : old[index];
    if (match && (used.has(match) || match.nodeName !== next.nodeName || keyOf(match) !== key)) match = null;
    if (match) {
      used.add(match);
      if (patch(match, next)) changed = true;
    } else {
      match = next;
      changed = true;
      if (next.nodeType === 1 && key && old.length && !still()) next.classList.add('is-entering');
    }
    if (host.childNodes[index] !== match) place(host, match, host.childNodes[index] || null);
  });

  while (host.childNodes.length > nodes.length) {
    host.lastChild.remove();
    changed = true;
  }
  return changed;
}

/** Makes the children of `host` match `nodes`; items that change place slide to it. */
export function morph(host, nodes) {
  const list = [...nodes];
  const before = new Map();
  if (!still() && host.isConnected && host.offsetParent) {
    for (const child of host.children) if (child.dataset.key) before.set(child, child.getBoundingClientRect());
  }
  const changed = patchChildren(host, list);
  for (const [child, from] of before) {
    if (!child.isConnected) continue;
    const to = child.getBoundingClientRect();
    const dx = from.left - to.left;
    const dy = from.top - to.top;
    // A far jump is a scroll or a new list, not a reorder.
    if ((Math.abs(dx) > 1 || Math.abs(dy) > 1) && Math.abs(dy) < 600) {
      child.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: 320, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
    }
  }
  return changed;
}
