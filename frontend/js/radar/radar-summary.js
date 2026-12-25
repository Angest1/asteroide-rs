/** Detail of the figures at the top: the bar is one line, so the rest opens under each one. */
import { element } from '../dom.js';

const GAP = 6;

/** The bar shows a short name; the detail and screen readers get the whole one. */
function nameOf(card) {
  const label = card.querySelector('.radar-kpi-label');
  return label.dataset.name || label.textContent;
}

export function bindSummaryDetail(strip) {
  const pop = element('div', 'radar-kpi-pop hidden');
  pop.id = 'radar-kpi-pop';
  pop.setAttribute('role', 'tooltip');
  strip.after(pop);
  let current = null;

  const fill = () => {
    if (!current) return;
    const lines = [element('strong', '', nameOf(current))];
    for (const line of current.querySelectorAll('small, .radar-kpi-extra')) {
      if (!line.textContent.trim()) continue;
      const copy = line.cloneNode(true);
      for (const node of [copy, ...copy.querySelectorAll('[id]')]) node.removeAttribute('id');
      lines.push(copy);
    }
    pop.replaceChildren(...lines);
    const box = current.getBoundingClientRect();
    pop.style.top = `${box.bottom + GAP}px`;
    pop.style.left = `${Math.max(8, Math.min(box.left, window.innerWidth - pop.offsetWidth - 8))}px`;
  };
  const show = (card) => {
    if (card === current) return;
    current?.removeAttribute('aria-describedby');
    current = card;
    pop.classList.toggle('hidden', !card);
    card?.setAttribute('aria-describedby', pop.id);
    fill();
  };

  for (const card of strip.querySelectorAll('.radar-kpi-card')) {
    card.tabIndex = 0;
    card.setAttribute('role', 'group');
    card.setAttribute('aria-label', nameOf(card));
    card.addEventListener('pointerenter', () => show(card));
    card.addEventListener('pointerleave', () => show(null));
    card.addEventListener('focus', () => show(card));
    card.addEventListener('blur', () => show(null));
  }
  strip.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !current) return;
    e.stopPropagation();
    show(null);
  });
  // The figures change while the detail is open.
  new MutationObserver(fill).observe(strip, { subtree: true, childList: true, characterData: true });
}
