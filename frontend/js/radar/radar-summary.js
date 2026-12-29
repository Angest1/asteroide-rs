/** Detail of the figures of the header: the bar is one line, so the rest opens under each one. */
import { element } from '../dom.js';

const GAP = 6;
/** Time to reach the detail with the pointer: it has a day per square. */
const LEAVE_MS = 140;

/** The bar shows a short name; the detail and screen readers get the whole one. */
function nameOf(card) {
  const label = card.querySelector('.radar-kpi-label');
  return label.dataset.name || label.textContent;
}

export function bindSummaryDetail(strip, onShow) {
  const pop = element('div', 'radar-kpi-pop hidden');
  pop.id = 'radar-kpi-pop';
  pop.setAttribute('role', 'tooltip');
  // Out of the bar: inside, its width would count as one more figure and change what fits, and the
  // panels over the view would cover it.
  document.body.append(pop);
  let current = null;
  let charts = [];
  let timer = 0;

  const fill = () => {
    if (!current) return;
    const lines = [element('strong', '', nameOf(current))];
    for (const line of current.querySelectorAll('small, .radar-kpi-extra')) {
      if (!line.textContent.trim()) continue;
      const copy = line.cloneNode(true);
      for (const node of [copy, ...copy.querySelectorAll('[id]')]) node.removeAttribute('id');
      lines.push(copy);
    }
    pop.replaceChildren(...lines, ...charts);
    const box = current.getBoundingClientRect();
    pop.style.top = `${box.bottom + GAP}px`;
    pop.style.left = `${Math.max(8, Math.min(box.left, window.innerWidth - pop.offsetWidth - 8))}px`;
  };
  const show = (card) => {
    if (card === current) return;
    current?.removeAttribute('aria-describedby');
    // A chart is lent to the detail: a copy of a canvas would be empty.
    current?.append(...charts);
    current = card;
    charts = card ? [...card.querySelectorAll('.radar-kpi-detail')] : [];
    pop.classList.toggle('hidden', !card);
    card?.setAttribute('aria-describedby', pop.id);
    fill();
    if (card) onShow?.();
  };
  const enter = (card) => { clearTimeout(timer); show(card); };
  const leave = () => {
    clearTimeout(timer);
    timer = setTimeout(() => show(null), LEAVE_MS);
  };
  pop.addEventListener('pointerenter', () => clearTimeout(timer));
  pop.addEventListener('pointerleave', leave);

  // The limit is a button with its own hint.
  for (const card of strip.querySelectorAll('.radar-kpi-card:not(button)')) {
    card.tabIndex = 0;
    card.setAttribute('role', 'group');
    card.setAttribute('aria-label', nameOf(card));
    card.addEventListener('pointerenter', () => enter(card));
    card.addEventListener('pointerleave', leave);
    card.addEventListener('focus', () => enter(card));
    card.addEventListener('blur', () => show(null));
  }
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !current) return;
    e.stopPropagation();
    show(null);
  }, true);
  // The figures change while the detail is open.
  new MutationObserver(fill).observe(strip, { subtree: true, childList: true, characterData: true });
}
