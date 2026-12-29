/** Progress bar cut in phases: one piece for each, so what is done, running and left is seen at once. */
import { element } from '../../dom.js';
import { t } from '../../i18n.js';

/** `parts`: `{ state: completed | in_progress | review | pending, name }`. `label` says it in words. */
export function segments(parts, label) {
  const done = parts.filter((p) => p.state === 'completed').length;
  const box = element('div', 'phase-bar');
  const bar = element('div', `phase-track${parts.length > 20 ? ' is-dense' : ''}`);
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', String(parts.length));
  bar.setAttribute('aria-valuenow', String(done));
  bar.setAttribute('aria-valuetext', label);
  bar.setAttribute('aria-label', t('agents.phases'));
  for (const part of parts) {
    const piece = element('span', `phase-piece is-${part.state}`);
    piece.title = `${t(`agents.step.${part.state}`)} ${part.name}`;
    bar.append(piece);
  }
  const count = element('small', '', `${done}/${parts.length}`);
  count.title = label;
  count.dataset.flash = '';
  box.append(bar, count);
  return box;
}
