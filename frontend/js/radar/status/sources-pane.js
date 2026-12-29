/** «Fuentes y límites» in Settings: what the radar watches and how each limit is read. */
import { $, element } from '../../dom.js';
import { t } from '../../i18n.js';
import { providerMeta } from '../radar-graph.js';
import { providerTag } from '../radar-inspector.js';
import { morph } from '../radar-morph.js';
import { action, toggle } from './limits-card.js';

const REMOVABLE = ['installed', 'outdated', 'disabled'];

function sourceCard(src, limits, ctx) {
  const name = providerMeta(src.provider).label;
  const card = element('div', 'source-card');
  card.dataset.key = `src:${src.provider}`;
  const head = element('div', 'source-head');
  head.append(providerTag(src.provider), element('small', 'muted', t('sources.counts', { live: src.activeSessions, total: src.totalSessions })));
  card.append(head, toggle(src.enabled, t('sources.watch', { name }), () => ctx.onSource(src.provider, !src.enabled), ctx.busy));
  if (limits?.probe) {
    card.append(
      toggle(limits.probe.enabled, t('limits.probe', { name }), () => ctx.onProbe(src.provider, !limits.probe.enabled), ctx.busy),
      element('small', 'muted', t('limits.probeHint')),
    );
  }
  if (src.watchPaths?.length) {
    const paths = element('details', 'radar-paths');
    paths.append(element('summary', '', t('sources.folders')));
    for (const p of src.watchPaths) paths.append(element('div', 'radar-mono muted', p));
    card.append(paths);
  }
  return card;
}

function pluginCard(plugin, ctx) {
  if (!plugin || plugin.state === 'unknown') return null;
  const { state } = plugin;
  const card = element('div', 'source-card');
  card.dataset.key = 'plugin';
  card.append(element('strong', '', t('sources.plugin')));
  let text = `limits.plugin.${state}`;
  if (state === 'installed') {
    text = plugin.blockedByToken ? 'limits.plugin.blocked' : plugin.lastReadingMs ? 'sources.pluginWorks' : 'limits.plugin.waiting';
  }
  card.append(element('small', 'muted', t(text)));
  const row = element('div', 'source-actions');
  if (state === 'not_installed') row.append(action(t('limits.plugin.install'), () => ctx.onPlugin('install'), ctx.busy));
  if (state === 'outdated') row.append(action(t('limits.plugin.update'), () => ctx.onPlugin('install'), ctx.busy));
  if (REMOVABLE.includes(state)) row.append(action(t('limits.plugin.remove'), () => ctx.onPlugin('remove'), ctx.busy));
  if (row.childNodes.length) card.append(row);
  return card;
}

/** `read()` gives `{ sources, limits, busy }`; the rest are the actions. */
export class SourcesPane {
  constructor(ctx) {
    this.ctx = ctx;
    this.host = $('#settings-pane-sources');
  }

  render() {
    if (!this.host || this.host.classList.contains('hidden')) return;
    const { sources, limits, busy } = this.ctx.read();
    const ctx = { ...this.ctx, busy };
    // A source that was turned off stays listed: this is where it is turned on again.
    const shown = sources.filter((s) => s.detected || !s.enabled);
    const missing = sources.filter((s) => !shown.includes(s)).map((s) => providerMeta(s.provider).label);
    const nodes = shown.map((s) => sourceCard(s, limits?.providers.find((p) => p.provider === s.provider), ctx));
    if (!sources.length) nodes.push(element('p', 'muted', t('common.loading')));
    const plugin = pluginCard(limits?.claudePlugin, ctx);
    if (plugin) nodes.push(plugin);
    if (missing.length) nodes.push(element('small', 'muted settings-wide', t('sources.missing', { names: missing.join(', ') })));
    morph(this.host, nodes);
  }
}
