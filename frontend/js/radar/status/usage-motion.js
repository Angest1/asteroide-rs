/** Change between bars and rings: the cards slide to their new place and each gauge fills again. */
import { slideBlocks } from './agents-motion.js';

const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
const SHOW_MS = 320;
const FILL_MS = 620;
const STEP_MS = 35;

const still = () => window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches || false;

/** `change` paints the new mode. */
export function animateModeChange(host, change) {
  if (still()) { change(); return; }
  slideBlocks(host, change, '.usage-tile, .usage-tiles ~ *');
  [...host.querySelectorAll('.usage-tile')].forEach((tile, i) => {
    for (const old of tile.getAnimations({ subtree: true })) if (old.id === 'usage-mode') old.cancel();
    const delay = i * STEP_MS;
    const play = (el, from_, ms) => el.animate([from_, {}], { id: 'usage-mode', duration: ms, delay, easing: EASE, fill: 'backwards' });
    for (const gauge of tile.querySelectorAll('.usage-gauge')) {
      play(gauge, { opacity: 0 }, SHOW_MS);
      const dial = gauge.querySelector('.ring-dial');
      if (dial) play(dial, { transform: 'scale(0.6)' }, SHOW_MS);
      const ring = gauge.querySelector('.ring-fill');
      if (ring) play(ring, { strokeDasharray: '0 100' }, FILL_MS);
      const bar = gauge.querySelector('.status-bar-fill');
      if (bar) play(bar, { transform: 'translateX(-100%)' }, FILL_MS);
      const mark = gauge.querySelector('.status-bar-mark');
      if (mark) play(mark, { opacity: 0, transform: 'scaleY(0)' }, FILL_MS);
    }
  });
}
