/**
 * Character of an agent: the official logo of its provider, untouched, plus an accessory of its own
 * and an object for what it is doing. The logo moves according to the phase.
 */
import { providerLogo } from '../../brand-logos.js';
import { element, svgNode } from '../../dom.js';
import { HELPER, TRAITS } from './agent-traits.js';

/** Object of each phase, 5 by 5. */
export const PROP = {
  thinking: ['.....', '.....', 'p.p.p', '.....', '.....'],
  exploring: ['.ppp.', 'p...p', 'p...p', '.ppp.', '....p'],
  planning: ['p.ppp', '.....', 'p.ppp', '.....', 'p.pp.'],
  editing: ['...pp', '..ppp', '.ppp.', 'ppp..', 'pp...'],
  running_command: ['p....', '.p...', '..p..', '.p...', 'p.ppp'],
  reviewing: ['.....', '....p', 'p..p.', '.pp..', '.....'],
  waiting_input: ['.ppp.', 'p...p', '..pp.', '.....', '..p..'],
  idle: ['pppp.', '..p..', '.p...', 'pppp.', '.....'],
  error: ['..p..', '..p..', '..p..', '.....', '..p..'],
};

function pixels(rows, className, colours = {}) {
  const cells = rows.flatMap((row, y) => [...row].map((c, x) => (
    c === '.' ? '' : `<rect x="${x}" y="${y}" width="1.03" height="1.03"${colours[c] ? ` fill="${colours[c]}"` : ''}/>`)));
  const width = Math.max(...rows.map((r) => r.length));
  return svgNode(`<svg class="${className}" viewBox="0 0 ${width} ${rows.length}" style="width:${width * 2}px;height:${rows.length * 2}px" shape-rendering="crispEdges" aria-hidden="true">${cells.join('')}</svg>`);
}

/** Phase the character plays. */
export function mascotPhase(phase, active) {
  if (!active) return 'idle';
  if (phase === 'waiting_human') return 'waiting_input';
  return PROP[phase] ? phase : 'thinking';
}

/** Object of a phase. A new one comes in instead of changing pixel by pixel. */
export function mascotProp(phase) {
  const prop = pixels(PROP[phase], 'mascot-prop');
  prop.dataset.key = `prop:${phase}`;
  return prop;
}

/** Decoration: the card says the provider and the phase in words. */
export function mascot(provider, phase, active, trait) {
  const shown = mascotPhase(phase, active);
  const box = element('span', 'mascot');
  box.dataset.phase = shown;
  box.dataset.provider = provider;
  box.setAttribute('aria-hidden', 'true');
  const body = element('span', 'mascot-body');
  const { a, b, rows } = trait === 'helper' ? HELPER : TRAITS[trait] || TRAITS.cap;
  body.append(providerLogo(provider, 'mascot-logo'), pixels(rows, 'mascot-hat', { a, b }));
  box.append(element('span', 'mascot-shadow'), body, mascotProp(shown));
  return box;
}
