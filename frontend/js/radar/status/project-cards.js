/** Roadmap file of the projects where the agents work. */
import { element, icon } from '../../dom.js';
import { fmtNumber } from '../../format.js';
import { t } from '../../i18n.js';
import { segments } from './segments.js';

const PIECE = { done: 'completed', review: 'review', running: 'in_progress', open: 'pending' };
const STATE_ICON = { done: 'check', review: 'eye', running: 'circle-dot', open: 'circle' };

/** Finished part of a phase: its steps or, when it lists none, its state. */
export function phaseShare(phase) {
  if (phase.state === 'done') return 1;
  if (!phase.steps.length) return 0;
  return phase.steps.filter((s) => s.done).length / phase.steps.length;
}

export function roadmapShare(roadmap) {
  const { phases } = roadmap;
  return phases.length ? phases.reduce((sum, p) => sum + phaseShare(p), 0) / phases.length : 0;
}

/** `named`: more than one project is shown, so each one says its name. */
export function roadmapNodes({ project, roadmap, error }, named) {
  const out = named ? [element('strong', 'roadmap-project', project.split(/[\\/]/).filter(Boolean).pop() || project)] : [];
  if (error) return [...out, element('p', 'muted', t('roadmap.error'))];
  if (roadmap.goal) out.push(element('p', 'roadmap-goal', roadmap.goal));
  out.push(segments(roadmap.phases.map((p) => ({ state: PIECE[p.state], name: p.name })), t('limits.pct', { pct: Math.round(roadmapShare(roadmap) * 100) })));
  roadmap.phases.forEach((phase, i) => {
    const row = element('div', `roadmap-phase is-${phase.state}`);
    row.dataset.key = `phase:${project}:${i}`;
    const head = element('div', 'roadmap-head');
    head.append(icon(STATE_ICON[phase.state]), element('span', 'roadmap-name', phase.name), element('small', 'muted', t(`roadmap.state.${phase.state}`)));
    row.append(head);
    const facts = [];
    if (phase.steps.length) {
      facts.push(t('roadmap.steps', { done: phase.steps.filter((s) => s.done).length, total: phase.steps.length }));
      if (phase.state !== 'done') row.append(segments(phase.steps.map((s) => ({ state: s.done ? 'completed' : 'pending', name: s.name })), phase.name));
    }
    if (phase.hours && phase.state !== 'done') facts.push(t('roadmap.hours', { min: fmtNumber(phase.hours[0], 1), max: fmtNumber(phase.hours[1], 1) }));
    if (facts.length) row.append(element('small', 'muted', facts.join(' · ')));
    out.push(row);
  });
  return out;
}
