/**
 * Vista 5: Telemetry Console & Traceability Log.
 * Full operations center analytics (provider distribution, phase breakdown, action totals)
 * + searchable, filterable audit table + safe JSON / CSV export (with formula neutralization).
 */
import { element } from '../dom.js';
import { applyTranslations, t } from '../i18n.js';
import { elapsed, phaseLabel, providerMeta } from './radar-graph.js';
import { providerTag } from './radar-inspector.js';
import { actionIcon, actionTag, phaseIcon } from './radar-icons.js';
import { morph } from './radar-morph.js';
import { actionTarget, commandPurpose, fileNodeId, isRunning } from './radar-model.js';

function fmtTime(ms) {
  const d = new Date(ms);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function fmtIso(ms) {
  return new Date(ms).toISOString();
}

function baseName(p) {
  const s = String(p || '');
  const parts = s.split(/[\\/]/);
  return parts[parts.length - 1] || s;
}

/**
 * Neutralize spreadsheet formula prefixes (`=`, `+`, `-`, `@`, `\t`, `\r`) per `input-hardening`.
 */
function csvCell(val) {
  let s = String(val ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function downloadBlob(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const COLUMNS = [
  ['time', 'log.time'],
  ['provider', 'common.provider'],
  ['phase', 'common.phase'],
  ['action', 'log.action'],
  ['target', 'log.target'],
  ['took', 'log.duration'],
  ['workspace', 'graph.kind.workspace'],
];

function cell(name, className = '') {
  const td = element('td', `is-${name}${className ? ` ${className}` : ''}`);
  td.setAttribute('role', 'cell');
  return td;
}

export class RadarTelemetryConsole {
  constructor(root, { onSelectNode }) {
    this.root = root;
    this.onSelectNode = onSelectNode;
    this.snapshot = null;
    this.query = '';
    this.actionFilter = '';
    this.initialized = false;
  }

  ensureShell() {
    if (this.initialized) return;
    this.initialized = true;
    this.root.replaceChildren();
    this.root.classList.add('telemetry-view');

    const analytics = element('div', 'telemetry-analytics');
    this.providersCard = element('section', 'telemetry-card');
    this.phasesCard = element('section', 'telemetry-card');
    this.actionsCard = element('section', 'telemetry-card');
    analytics.append(this.providersCard, this.phasesCard, this.actionsCard);

    const toolbar = element('div', 'telemetry-toolbar');
    const search = element('input', 'radar-search-input telemetry-search');
    search.type = 'search';
    search.dataset.i18nPlaceholder = 'log.searchPlaceholder';
    search.dataset.i18nAriaLabel = 'log.searchLabel';
    search.addEventListener('input', (e) => {
      this.query = (e.target.value || '').trim().toLowerCase();
      this.renderTable();
    });

    const actions = element('div', 'radar-window-group');
    actions.setAttribute('role', 'group');
    actions.dataset.i18nAriaLabel = 'log.filterLabel';
    for (const [val, label] of [
      ['', 'log.all'],
      ['command', 'log.commands'],
      ['edit', 'log.edits'],
      ['read', 'log.reads'],
      ['error', 'log.errors'],
    ]) {
      const btn = element('button', `radar-window-btn${val === '' ? ' active' : ''}`);
      btn.dataset.i18n = label;
      btn.type = 'button';
      btn.setAttribute('aria-pressed', String(val === ''));
      btn.addEventListener('click', () => {
        this.actionFilter = val;
        for (const b of actions.children) {
          b.classList.toggle('active', b === btn);
          b.setAttribute('aria-pressed', String(b === btn));
        }
        this.renderTable();
      });
      actions.append(btn);
    }

    const exportJsonBtn = element('button', 'radar-chip');
    exportJsonBtn.dataset.i18n = 'common.exportJson';
    exportJsonBtn.type = 'button';
    exportJsonBtn.addEventListener('click', () => this.exportJson());

    const exportCsvBtn = element('button', 'radar-chip');
    exportCsvBtn.dataset.i18n = 'common.exportCsv';
    exportCsvBtn.type = 'button';
    exportCsvBtn.addEventListener('click', () => this.exportCsv());

    toolbar.append(search, actions, exportJsonBtn, exportCsvBtn);

    const tableWrap = element('div', 'telemetry-table-wrap');
    // The narrow layout is a grid, which would take the meaning of a table away from screen readers.
    const table = element('table', 'telemetry-table');
    table.setAttribute('role', 'table');
    const thead = document.createElement('thead');
    thead.setAttribute('role', 'rowgroup');
    const tr = document.createElement('tr');
    tr.setAttribute('role', 'row');
    for (const [name, label] of COLUMNS) {
      const th = element('th', `is-${name}`);
      th.setAttribute('role', 'columnheader');
      th.dataset.i18n = label;
      tr.append(th);
    }
    thead.append(tr);
    this.tbody = document.createElement('tbody');
    this.tbody.setAttribute('role', 'rowgroup');
    table.append(thead, this.tbody);
    tableWrap.append(table);

    this.root.append(analytics, toolbar, tableWrap);
    applyTranslations(this.root);
  }

  setData(snapshot) {
    this.ensureShell();
    this.snapshot = snapshot;
    this.renderAnalytics();
    this.renderTable();
  }

  renderAnalytics() {
    const stats = this.snapshot?.stats || {};

    // 1. Providers breakdown
    const providers = [element('strong', '', t('metrics.byProvider'))];
    const provEntries = Object.entries(stats.providerCounts || {}).sort((a, b) => b[1] - a[1]);
    const maxProv = Math.max(1, ...provEntries.map(([, v]) => v));
    if (!provEntries.length) {
      providers.push(element('small', 'muted', t('common.noPeriodActivity')));
    } else {
      for (const [prov, count] of provEntries) {
        const meta = providerMeta(prov);
        providers.push(makeBarRow(prov, providerTag(prov), count, maxProv, meta.color));
      }
    }
    morph(this.providersCard, providers);

    // 2. Phases breakdown
    const phases = [element('strong', '', t('log.byPhase'))];
    const phaseEntries = Object.entries(stats.phaseCounts || {}).sort((a, b) => b[1] - a[1]);
    const maxPhase = Math.max(1, ...phaseEntries.map(([, v]) => v));
    if (!phaseEntries.length) {
      phases.push(element('small', 'muted', t('common.noPeriodActivity')));
    } else {
      for (const [phase, count] of phaseEntries.slice(0, 6)) {
        const col = phase === 'editing' ? 'var(--diff-add)' : phase === 'running_command' ? 'var(--warning)' : phase === 'error' ? 'var(--diff-del)' : 'var(--info)';
        const name = element('span', 'radar-event-verb');
        name.append(actionIcon(phaseIcon(phase)), phaseLabel(phase));
        phases.push(makeBarRow(phase, name, count, maxPhase, col));
      }
    }
    morph(this.phasesCard, phases);

    // 3. Operations breakdown
    const grid = element('div', 'telemetry-ops-grid');
    const items = [
      [t('log.reads'), stats.filesRead || 0, 'info', 'file'],
      [t('log.edits'), stats.filesEdited || 0, 'write', 'pencil'],
      [t('log.writes'), stats.filesWritten || 0, 'write', 'file-plus'],
      [t('log.deletes'), stats.filesDeleted || 0, 'del', 'trash'],
      [t('log.commands'), stats.commandsRun || 0, 'exec', 'terminal'],
      [t('log.collisions'), stats.collisionCount || 0, stats.collisionCount ? 'del' : 'muted', 'alert'],
    ];
    for (const [label, val, tone, iconName] of items) {
      const box = element('div', `telemetry-op-box tone-${tone}`);
      box.dataset.key = label;
      const value = element('strong', 'radar-mono', String(val));
      value.dataset.flash = '';
      const name = element('small', 'muted radar-event-verb');
      name.append(actionIcon(iconName, `tone-${tone}`), label);
      box.append(value, name);
      grid.append(box);
    }
    grid.dataset.key = 'ops';
    const heading = element('strong', '', t('log.operations'));
    morph(this.actionsCard, [heading, grid]);
  }

  filteredEvents() {
    const events = this.snapshot?.recentEvents || [];
    return events.filter((ev) => {
      if (ev.kind === 'phase_changed') return false;
      if (this.actionFilter === 'command' && !ev.commandSummary) return false;
      if (this.actionFilter === 'edit' && !['edit', 'write', 'delete'].includes(ev.fileAction)) return false;
      if (this.actionFilter === 'read' && !['read', 'search'].includes(ev.fileAction)) return false;
      if (this.actionFilter === 'error' && ev.status !== 'error') return false;
      if (this.query) {
        const hay = `${ev.provider} ${ev.phase} ${ev.targetPath || ''} ${ev.commandSummary || ''} ${ev.toolName || ''} ${ev.workspacePath || ''} ${ev.title || ''}`.toLowerCase();
        if (!hay.includes(this.query)) return false;
      }
      return true;
    });
  }

  renderTable() {
    if (!this.tbody) return;
    const rows = this.filteredEvents();
    if (!rows.length) {
      const tr = document.createElement('tr');
      tr.setAttribute('role', 'row');
      const td = cell('empty', 'muted');
      td.colSpan = COLUMNS.length;
      td.textContent = t('log.nothing');
      tr.append(td);
      morph(this.tbody, [tr]);
      return;
    }

    const out = [];
    for (const ev of rows.slice(0, 200)) {
      const tr = document.createElement('tr');
      tr.className = 'telemetry-row';
      tr.setAttribute('role', 'row');
      tr.tabIndex = 0;
      tr.dataset.key = `${ev.sessionId}:${ev.timestampMs}:${ev.callId || ev.targetPath || ev.commandSummary || ev.toolName || ev.kind}`;

      const onPick = () => {
        const targetId = ev.targetPath ? fileNodeId(ev.targetPath) : `sess:${ev.sessionId}`;
        const node = (this.snapshot?.nodes || []).find((n) => n.id === targetId)
          || (this.snapshot?.nodes || []).find((n) => n.id === `sess:${ev.sessionId}`);
        if (node) this.onSelectNode?.(node);
      };
      tr.onclick = onPick;
      tr.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onPick();
        }
      };

      const tdTime = cell('time', 'radar-mono muted');
      tdTime.textContent = fmtTime(ev.timestampMs);

      const tdProv = cell('provider');
      tdProv.append(providerTag(ev.provider));

      const tdPhase = cell('phase');
      const phase = element('span', 'radar-phase-badge');
      phase.append(actionIcon(phaseIcon(ev.phase)), phaseLabel(ev.phase));
      tdPhase.append(phase);

      const tdAct = cell('action');
      tdAct.append(actionTag(ev));

      const tdTarget = cell('target', 'radar-mono');
      const target = element('div', 'telemetry-target', actionTarget(ev) || '—');
      target.title = actionTarget(ev);
      const purpose = commandPurpose(ev);
      if (purpose) tdTarget.append(element('div', 'telemetry-purpose', purpose));
      tdTarget.append(target);
      if (ev.detailRedacted && !purpose) tdTarget.append(element('div', 'muted', ev.detailRedacted));

      const tdTook = cell('took', isRunning(ev) ? 'tone-exec' : 'muted');
      tdTook.textContent = isRunning(ev) ? t('log.running') : ev.endedAtMs ? elapsed(ev.endedAtMs - ev.timestampMs) : '—';

      const tdWs = cell('workspace', 'muted');
      tdWs.textContent = baseName(ev.workspacePath);
      tdWs.title = ev.workspacePath || '';

      tr.append(tdTime, tdProv, tdPhase, tdAct, tdTarget, tdTook, tdWs);
      out.push(tr);
    }
    morph(this.tbody, out);
  }

  exportJson() {
    const payload = {
      exportedAt: new Date().toISOString(),
      window: this.snapshot?.windowLabel,
      liveOnly: this.snapshot?.liveOnly,
      stats: this.snapshot?.stats,
      events: this.filteredEvents(),
    };
    downloadBlob(`asteroide-radar-${Date.now()}.json`, JSON.stringify(payload, null, 2), 'application/json');
  }

  exportCsv() {
    const header = ['timestamp_iso', 'provider', 'session_id', 'phase', 'action', 'target', 'workspace'];
    const lines = [header.join(',')];
    for (const ev of this.filteredEvents()) {
      const target = ev.targetPath || ev.commandSummary || ev.toolName || ev.title || '';
      const action = ev.fileAction || (ev.commandSummary ? 'exec' : ev.toolName ? 'tool' : 'event');
      lines.push([
        csvCell(fmtIso(ev.timestampMs)),
        csvCell(ev.provider),
        csvCell(ev.sessionId),
        csvCell(ev.phase),
        csvCell(action),
        csvCell(target),
        csvCell(ev.workspacePath || ''),
      ].join(','));
    }
    downloadBlob(`asteroide-radar-${Date.now()}.csv`, lines.join('\r\n'), 'text/csv;charset=utf-8');
  }
}

function makeBarRow(key, label, count, max, color) {
  const row = element('div', 'telemetry-bar-row');
  row.dataset.key = key;
  const head = element('div', 'radar-card-row');
  const value = element('span', 'radar-mono muted', String(count));
  value.dataset.flash = '';
  head.append(label, value);
  const track = element('div', 'telemetry-bar-track');
  const fill = element('div', 'telemetry-bar-fill');
  fill.style.transform = `scaleX(${Math.max(0.04, count / max).toFixed(3)})`;
  fill.style.background = color;
  track.append(fill);
  row.append(head, track);
  return row;
}
