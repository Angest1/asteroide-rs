/**
 * App-styled tooltips for every element that carries a `title` (or a `data-tooltip`).
 *
 * Native `title` attributes are adopted once into `data-tooltip` and removed, so the browser never shows
 * its own plain tooltip. A MutationObserver keeps adopting titles that components re-apply on every render
 * (which previously left the native tooltip fighting the app one, or showing alongside it). Delegated
 * pointer events mean dynamically rendered nodes work without re-wiring.
 */
let tip = null;
let current = null;
let hideTimer = 0;

const tooltipText = (target) => target.dataset.tooltip || target.getAttribute('title') || '';

function ensureTip() {
  if (tip) return tip;
  tip = document.createElement('div');
  tip.className = 'swe-tooltip';
  tip.setAttribute('role', 'tooltip');
  tip.hidden = true;
  document.body.append(tip);
  return tip;
}

function placementFor(target) {
  const rect = target.getBoundingClientRect();
  const node = ensureTip();
  const box = node.getBoundingClientRect();
  let placement = 'top';
  let top = rect.top - box.height - 9;
  if (top < 8) { placement = 'bottom'; top = rect.bottom + 9; }
  if (top + box.height > window.innerHeight - 8) {
    top = Math.max(8, window.innerHeight - box.height - 8);
  }
  let left = rect.left + rect.width / 2 - box.width / 2;
  left = Math.max(8, Math.min(left, window.innerWidth - box.width - 8));
  node.dataset.placement = placement;
  node.style.top = `${Math.round(top)}px`;
  node.style.left = `${Math.round(left)}px`;
}

/** A tooltip that says again what is already in sight, whole, only covers the screen. */
function repeats(target, text) {
  if (target.textContent.trim() !== text.trim()) return false;
  return [target, ...target.querySelectorAll('*')].every((node) => !node.clientWidth
    || (node.scrollWidth <= node.clientWidth + 1 && node.scrollHeight <= node.clientHeight + 1));
}

function show(target) {
  const text = tooltipText(target);
  if (!text || repeats(target, text)) return;
  clearTimeout(hideTimer);
  const node = ensureTip();
  node.textContent = text;
  node.hidden = false;
  current = target;
  placementFor(target);
  requestAnimationFrame(() => { if (current === target) node.classList.add('visible'); });
}

function hide() {
  if (!current) return;
  current = null;
  if (tip) tip.classList.remove('visible');
  clearTimeout(hideTimer);
  hideTimer = window.setTimeout(() => { if (!current && tip) tip.hidden = true; }, 150);
}

/** Move a native title onto our own data attribute and drop it, so only the app tooltip is ever used. */
function adopt(element) {
  const value = element.getAttribute('title');
  if (value) element.dataset.tooltip = value;
  element.removeAttribute('title');
}

function adoptTree(root) {
  if (!(root instanceof Element)) return;
  if (root.hasAttribute('title')) adopt(root);
  for (const node of root.querySelectorAll('[title]')) adopt(node);
}

const owner = (node) => (node instanceof Element ? node.closest('[data-tooltip], [title]') : null);

export function initTooltips() {
  adoptTree(document.body ?? document.documentElement);

  // Components re-apply `title` on every render; adopt it the moment it lands instead of letting the
  // browser show a native tooltip (and, if the pointer is already over it, surface ours immediately).
  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (mutation.type === 'attributes') {
        const target = mutation.target;
        if (!(target instanceof Element) || !target.hasAttribute('title')) continue;
        adopt(target);
        if (target === current) { if (tip) tip.textContent = tooltipText(target); }
        else if (target.matches(':hover')) show(target);
      } else {
        for (const node of mutation.addedNodes) adoptTree(node);
      }
    }
  });
  observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['title'] });

  document.addEventListener('pointerover', (event) => {
    const target = owner(event.target);
    if (!target) { if (current && !(event.relatedTarget instanceof Element && current.contains(event.relatedTarget))) hide(); return; }
    if (target === current) return;
    hide();
    show(target);
  });
  document.addEventListener('pointerout', (event) => {
    if (!current) return;
    if (owner(event.relatedTarget) === current) return;
    hide();
  });
  document.addEventListener('focusin', (event) => {
    const target = owner(event.target);
    if (target && target !== current) { hide(); show(target); }
  });
  document.addEventListener('focusout', (event) => {
    if (current && owner(event.relatedTarget) !== current) hide();
  });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') hide(); });
  window.addEventListener('scroll', () => { if (current) placementFor(current); }, true);
  window.addEventListener('resize', () => { if (current) placementFor(current); });
  document.addEventListener('pointerdown', () => hide());
}
