/**
 * «Agentes» and «Uso» tabs of the side panel (`D-056`): who works, and how much of each plan is left. Read-only.
 * Asking for the limits is what lets the server question the providers' CLIs, so it is asked
 * only while a person can see them (`D-051`).
 */
import { api, post } from '../../api.js';
import { confirmDialog } from '../../confirm.js';
import { $, element, icon, safeStorage } from '../../dom.js';
import { t, tPlural } from '../../i18n.js';
import { showNotice } from '../../ui.js';
import { providerMeta } from '../radar-graph.js';
import { titled } from '../radar-ins-cards.js';
import { actionIcon } from '../radar-icons.js';
import { onMediaThumbReady } from '../radar-media-thumbs.js';
import { morph } from '../radar-morph.js';
import { activeCount, agentNodes, waitingCount } from './agents-card.js';
import { bindFolds, moveAgents } from './agents-motion.js';
import { bindStrips, moveStrips } from './image-strip.js';
import { bindChartHover, limitNodes } from './limits-card.js';
import { limitTone, pctText, tightest, windowName } from './limits-model.js';
import { animateModeChange } from './usage-motion.js';
import { UsageStrip } from './usage-strip.js';
import { roadmapNodes } from './project-cards.js';
import { SourcesPane } from './sources-pane.js';

const LIMITS_MS = 15_000;
const AGENTS_MS = 5_000;
const PROJECT_MS = 30_000;
const IMAGES_MS = 5_000;
const HISTORY_MS = 5 * 60_000;
const TICK_MS = 1_000;
const MODE_KEY = 'asteroide.usageView';
const CLOSED_KEY = 'asteroide.agentsClosed';

export class StatusView {
  /** `opts`: `openTab()` (`agents`, `usage` or empty), `isHudVisible()`, `getSnapshot()`, `onFocusNode`, `onOpenFile`, `onOpenTab`, `onSource`, `onSettings`,
   * `wantsStrip()` (the view has the usage card over it), `onStripSize(bottom)`, `wantsPlans()` (another view shows the plans) and `onPlans(plans)`, called when they change. */
  constructor(host, opts) {
    this.host = host;
    this.opts = opts;
    this.data = { days: 7 };
    this.mode = safeStorage('get', MODE_KEY) === 'rings' ? 'rings' : 'bars';
    this.selected = '';
    this.closed = new Set((safeStorage('get', CLOSED_KEY) || '').split(',').filter(Boolean));
    this.failed = false;
    this.busy = false;
    this.asked = {};
    this.chip = $('#kpi-limit');
    const strip = $('#radar-usage-strip');
    this.strip = strip && new UsageStrip(strip, {
      onSelect: (provider) => { this.selected = provider; opts.onOpenTab(); },
      onSize: opts.onStripSize,
    });
    if (this.chip) this.chip.onclick = () => opts.onOpenTab();
    this.sources = new SourcesPane({
      read: () => ({ sources: opts.getSnapshot()?.sources || [], limits: this.data.limits, busy: this.busy }),
      onSource: (provider, enabled) => this.act(() => opts.onSource(provider, enabled)),
      onProbe: (provider, enabled) => this.act(() => post('/api/limits/config', { provider, enabled })),
      onPlugin: (action) => void this.changePlugin(action),
    });
    bindChartHover(host, () => this.data.history);
    bindStrips(host);
    bindFolds(host);
    // Several pictures arrive together: they are drawn in one go.
    let drawing = 0;
    onMediaThumbReady(() => {
      if (opts.openTab() === 'agents') drawing ||= requestAnimationFrame(() => { drawing = 0; this.render(); });
    });
    setInterval(() => this.tick(), TICK_MS);
  }

  tick() {
    if (document.hidden) return;
    const tab = this.opts.openTab();
    if (tab === 'usage' || this.opts.isHudVisible() || this.opts.wantsStrip()) this.load('limits', LIMITS_MS, () => api('/api/limits'));
    if (tab === 'usage') this.load('history', HISTORY_MS, () => api(`/api/limits/history?days=${this.data.days}`));
    if (tab === 'agents' || this.opts.wantsPlans()) this.load('plans', AGENTS_MS, () => this.askPlans());
    if (tab !== 'agents') return;
    this.load('roadmap', PROJECT_MS, () => api('/api/status/roadmap'));
    this.load('gallery', IMAGES_MS, () => api('/api/status/gallery'));
  }

  async askPlans() {
    const { plans } = await api('/api/status/agents');
    const key = JSON.stringify(plans.map((p) => [p.sessionId, p.steps]));
    if (key !== this.plansKey) {
      this.plansKey = key;
      this.opts.onPlans(plans);
    }
    return plans;
  }

  /** Ask for one part when it is due; two questions for the same part never overlap. */
  async load(part, every, ask) {
    const last = this.asked[part];
    if (last && (last.running || Date.now() - last.at < every)) return;
    const mine = { running: true, at: Date.now() };
    this.asked[part] = mine;
    try {
      const got = await ask();
      if (this.asked[part] !== mine) return;
      this.data[part] = got;
      if (part === 'limits') this.failed = false;
    } catch {
      if (part === 'limits') this.failed = true;
    } finally {
      mine.running = false;
    }
    if (part === 'limits') {
      this.renderChip();
      this.renderStrip();
    }
    this.render();
  }

  reload(part) {
    delete this.asked[part];
    this.tick();
  }

  async act(run, ok = '') {
    if (this.busy) return;
    this.busy = true;
    this.render();
    try {
      await run();
      if (ok) showNotice(ok);
    } catch (err) {
      showNotice(err.message, true);
    } finally {
      this.busy = false;
      this.reload('limits');
      this.render();
    }
  }

  async changePlugin(action) {
    const ok = await confirmDialog({
      eyebrow: 'CLAUDE',
      title: t(`limits.plugin.${action}Title`),
      message: t(`limits.plugin.${action}Message`),
      detail: action === 'install' ? t('limits.plugin.installDetail') : '',
      confirmText: t(`limits.plugin.${action}`),
      cancelText: t('common.cancel'),
      variant: action === 'install' ? 'info' : 'warning',
    });
    if (!ok) return;
    await this.act(() => post('/api/limits/claude-plugin', { action, confirm: true }), t(`limits.plugin.${action}Done`));
  }

  /** The section of the sources is on screen. The limits are read once so that their switches can be shown. */
  showSources() {
    this.sources.render();
    if (!this.data.limits) this.load('limits', LIMITS_MS, () => api('/api/limits'));
  }

  /** A new snapshot: the count of agents that wait is seen from any tab. */
  sync() {
    const count = waitingCount(this.opts.getSnapshot());
    const badge = $('#radar-agents-waiting');
    if (badge) {
      badge.classList.toggle('hidden', !count);
      badge.textContent = count ? String(count) : '';
      badge.parentElement.title = count ? tPlural('agents.waiting', count) : '';
    }
    this.sources.render();
    this.renderStrip();
  }

  /** The card over the canvas, unless the tab beside it already says the same. */
  renderStrip() {
    this.strip?.render(this.data.limits, this.opts.wantsStrip() && this.opts.openTab() !== 'usage');
  }

  /** The tightest limit, always at hand in the KPI strip. */
  renderChip() {
    if (!this.chip) return;
    const best = tightest(this.data.limits);
    this.chip.classList.toggle('hidden', !best);
    if (!best) return;
    const { provider, window: w } = best;
    const name = providerMeta(provider).label;
    this.chip.dataset.tone = limitTone(w.usedPct);
    $('#kpi-limit-value').textContent = pctText(w);
    this.chip.title = t('limits.chip', { name, window: windowName(w), pct: pctText(w) });
    this.chip.setAttribute('aria-label', this.chip.title);
  }

  card(key, iconName, title, nodes, tool = null) {
    const card = element('section', 'radar-ins-card status-card');
    card.dataset.key = `status:${key}`;
    const head = titled(iconName, title);
    if (tool) head.append(tool);
    card.append(head, ...nodes);
    return card;
  }

  refreshButton() {
    const btn = element('button', 'status-refresh');
    btn.type = 'button';
    btn.title = t('limits.refresh');
    btn.setAttribute('aria-label', btn.title);
    btn.disabled = this.busy;
    btn.append(icon('refresh', this.busy ? 'spinning' : ''));
    btn.onclick = () => this.act(async () => {
      const { accepted } = await post('/api/limits/refresh', {});
      showNotice(t(accepted ? 'limits.refreshing' : 'limits.refreshWait'));
    });
    return btn;
  }

  modeSwitch() {
    const group = element('div', 'usage-modes');
    group.dataset.mode = this.mode;
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', t('limits.view.label'));
    for (const mode of ['bars', 'rings']) {
      const btn = element('button', 'usage-mode', t(`limits.view.${mode}`));
      btn.type = 'button';
      btn.setAttribute('aria-pressed', String(this.mode === mode));
      btn.onclick = () => {
        if (this.mode === mode) return;
        this.mode = mode;
        safeStorage('set', MODE_KEY, mode);
        animateModeChange(this.host, () => this.render());
      };
      group.append(btn);
    }
    return group;
  }

  usageCards() {
    const { limits, history, days } = this.data;
    const tools = element('div', 'status-tools');
    tools.append(this.modeSwitch(), this.refreshButton());
    return [this.card('limits', 'clock', t('limits.title'), limitNodes({
      report: limits,
      failed: this.failed,
      history,
      days,
      busy: this.busy,
      mode: this.mode,
      selected: this.selected,
      onSelect: (provider) => { this.selected = provider; this.render(); },
      onDays: (n) => { this.data.days = n; this.reload('history'); this.render(); },
      onInstall: () => void this.changePlugin('install'),
    }), tools)];
  }

  /** A card that folds and remembers it. */
  fold(key, iconName, title, nodes) {
    const card = element('details', 'radar-ins-card status-card status-fold');
    card.dataset.key = `status:${key}`;
    card.open = !this.closed.has(key);
    const head = element('summary', 'radar-section-title');
    head.append(actionIcon(iconName), title);
    head.onclick = () => {
      if (!this.closed.delete(key)) this.closed.add(key);
      safeStorage('set', CLOSED_KEY, [...this.closed].join(','));
    };
    card.append(head, ...nodes);
    return card;
  }

  agentCards() {
    const { plans, roadmap, gallery } = this.data;
    const snapshot = this.opts.getSnapshot();
    const cards = [this.card('agents', 'bot', `${t('agents.title')} (${activeCount(snapshot)})`, agentNodes({
      snapshot, plans, images: gallery?.images, onFocusNode: this.opts.onFocusNode, onOpenFile: this.opts.onOpenFile, onSettings: this.opts.onSettings,
    }))];
    const maps = (roadmap?.roadmaps || []).filter((m) => m.error || m.roadmap.phases.length);
    if (maps.length) {
      cards.push(this.fold('roadmap', 'checklist', t('roadmap.title'), maps.flatMap((m) => roadmapNodes(m, maps.length > 1))));
    }
    return cards;
  }

  render() {
    this.sources.render();
    const tab = this.opts.openTab();
    if (!tab) return;
    const cards = tab === 'usage' ? this.usageCards() : this.agentCards();
    if (this.host.dataset.view !== tab) {
      this.host.dataset.view = tab;
      for (const card of cards) card.classList.add('is-entering');
      moveStrips(this.host, () => this.host.replaceChildren(...cards));
    } else if (tab === 'agents') moveAgents(this.host, () => moveStrips(this.host, () => morph(this.host, cards)));
    else moveStrips(this.host, () => morph(this.host, cards));
  }
}
