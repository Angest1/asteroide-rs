/**
 * Vista 5: Telemetry Console & Traceability Log.
 * Full operations center analytics (provider distribution, phase breakdown, action totals)
 * + searchable, filterable audit table + safe JSON / CSV export (with formula neutralization).
 */
import { element } from '../dom.js';
import { phaseLabel, providerMeta } from './radar-graph.js';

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

export class RadarTelemetryConsole {
  constructor(root, { onSelectNode }) {
    this.root = root;
    this.onSelectNode = onSelectNode;
    this.snapshot = null;
    this.query = '';
    this.phaseFilter = '';
    this.actionFilter = '';
    this.initialized = false;
  }

  ensureShell() {
    if (this.initialized) return;
    this.initialized = true;
    this.root.replaceChildren();

    const analytics = element('div', 'telemetry-analytics');
    this.providersCard = element('section', 'telemetry-card');
    this.phasesCard = element('section', 'telemetry-card');
    this.actionsCard = element('section', 'telemetry-card');
    analytics.append(this.providersCard, this.phasesCard, this.actionsCard);

    const toolbar = element('div', 'telemetry-toolbar');
    const search = element('input', 'radar-search-input telemetry-search');
    search.type = 'search';
    search.placeholder = 'Buscar en el log (archivo, comando, tool, workspace)…';
    search.setAttribute('aria-label', 'Buscar en el log de trazabilidad');
    search.addEventListener('input', (e) => {
      this.query = (e.target.value || '').trim().toLowerCase();
      this.renderTable();
    });

    const phaseSel = element('select', 'telemetry-select');
    phaseSel.setAttribute('aria-label', 'Filtrar por fase');
    for (const [val, label] of [
      ['', 'Todas las fases'],
      ['editing', 'EDITING'],
      ['exploring', 'EXPLORING'],
      ['running_command', 'RUNNING'],
      ['thinking', 'THINKING'],
      ['planning', 'PLANNING'],
      ['reviewing', 'REVIEWING'],
      ['error', 'ERROR'],
    ]) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = label;
      phaseSel.append(opt);
    }
    phaseSel.addEventListener('change', (e) => {
      this.phaseFilter = e.target.value;
      this.renderTable();
    });

    const actionSel = element('select', 'telemetry-select');
    actionSel.setAttribute('aria-label', 'Filtrar por tipo de acción');
    for (const [val, label] of [
      ['', 'Todas las acciones'],
      ['edit', 'Edit'],
      ['write', 'Write'],
      ['read', 'Read'],
      ['delete', 'Delete'],
      ['command', 'Command'],
    ]) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = label;
      actionSel.append(opt);
    }
    actionSel.addEventListener('change', (e) => {
      this.actionFilter = e.target.value;
      this.renderTable();
    });

    const exportJsonBtn = element('button', 'radar-chip', 'Exportar JSON');
    exportJsonBtn.type = 'button';
    exportJsonBtn.addEventListener('click', () => this.exportJson());

    const exportCsvBtn = element('button', 'radar-chip', 'Exportar CSV');
    exportCsvBtn.type = 'button';
    exportCsvBtn.addEventListener('click', () => this.exportCsv());

    toolbar.append(search, phaseSel, actionSel, exportJsonBtn, exportCsvBtn);

    const tableWrap = element('div', 'telemetry-table-wrap');
    const table = element('table', 'telemetry-table');
    const thead = document.createElement('thead');
    const tr = document.createElement('tr');
    for (const h of ['Hora', 'Proveedor', 'Fase', 'Acción', 'Objetivo (Archivo / Comando / Tool)', 'Workspace']) {
      const th = document.createElement('th');
      th.textContent = h;
      tr.append(th);
    }
    thead.append(tr);
    this.tbody = document.createElement('tbody');
    table.append(thead, this.tbody);
    tableWrap.append(table);

    this.root.append(analytics, toolbar, tableWrap);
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
    this.providersCard.replaceChildren(element('strong', '', 'Distribución por Proveedor'));
    const provEntries = Object.entries(stats.providerCounts || {}).sort((a, b) => b[1] - a[1]);
    const maxProv = Math.max(1, ...provEntries.map(([, v]) => v));
    if (!provEntries.length) {
      this.providersCard.append(element('small', 'muted', 'Sin sesiones en esta ventana'));
    } else {
      for (const [prov, count] of provEntries) {
        const meta = providerMeta(prov);
        this.providersCard.append(makeBarRow(meta.label, count, maxProv, meta.color));
      }
    }

    // 2. Phases breakdown
    this.phasesCard.replaceChildren(element('strong', '', 'Distribución por Fase'));
    const phaseEntries = Object.entries(stats.phaseCounts || {}).sort((a, b) => b[1] - a[1]);
    const maxPhase = Math.max(1, ...phaseEntries.map(([, v]) => v));
    if (!phaseEntries.length) {
      this.phasesCard.append(element('small', 'muted', 'Sin eventos clasificados'));
    } else {
      for (const [phase, count] of phaseEntries.slice(0, 6)) {
        const col = phase === 'editing' ? '#34d399' : phase === 'running_command' ? '#fbbf24' : phase === 'error' ? '#f87171' : '#38bdf8';
        this.phasesCard.append(makeBarRow(phaseLabel(phase), count, maxPhase, col));
      }
    }

    // 3. Operations breakdown
    this.actionsCard.replaceChildren(element('strong', '', 'Operaciones Registradas'));
    const grid = element('div', 'telemetry-ops-grid');
    const items = [
      ['Lecturas', stats.filesRead || 0, 'info'],
      ['Ediciones', stats.filesEdited || 0, 'write'],
      ['Escrituras', stats.filesWritten || 0, 'write'],
      ['Borrados', stats.filesDeleted || 0, 'del'],
      ['Comandos', stats.commandsRun || 0, 'exec'],
      ['Colisiones', stats.collisionCount || 0, stats.collisionCount ? 'del' : 'muted'],
    ];
    for (const [label, val, tone] of items) {
      const box = element('div', `telemetry-op-box tone-${tone}`);
      box.append(element('strong', 'radar-mono', String(val)), element('small', 'muted', label));
      grid.append(box);
    }
    this.actionsCard.append(grid);
  }

  filteredEvents() {
    const events = this.snapshot?.recentEvents || [];
    return events.filter((ev) => {
      if (this.phaseFilter && ev.phase !== this.phaseFilter) return false;
      if (this.actionFilter) {
        if (this.actionFilter === 'command' && !ev.commandSummary) return false;
        if (this.actionFilter !== 'command' && ev.fileAction !== this.actionFilter) return false;
      }
      if (this.query) {
        const hay = `${ev.provider} ${ev.phase} ${ev.targetPath || ''} ${ev.commandSummary || ''} ${ev.toolName || ''} ${ev.workspacePath || ''} ${ev.title || ''}`.toLowerCase();
        if (!hay.includes(this.query)) return false;
      }
      return true;
    });
  }

  renderTable() {
    if (!this.tbody) return;
    this.tbody.replaceChildren();
    const rows = this.filteredEvents();
    if (!rows.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 6;
      td.className = 'muted';
      td.textContent = 'Sin registros que coincidan con el filtro actual.';
      tr.append(td);
      this.tbody.append(tr);
      return;
    }

    for (const ev of rows.slice(0, 200)) {
      const meta = providerMeta(ev.provider);
      const tr = document.createElement('tr');
      tr.className = 'telemetry-row';
      tr.tabIndex = 0;

      const onPick = () => {
        const targetId = ev.targetPath ? `file:${ev.targetPath}` : `sess:${ev.sessionId}`;
        const node = (this.snapshot?.nodes || []).find((n) => n.id === targetId)
          || (this.snapshot?.nodes || []).find((n) => n.id === `sess:${ev.sessionId}`);
        if (node) this.onSelectNode?.(node);
      };
      tr.addEventListener('click', onPick);
      tr.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onPick();
        }
      });

      const tdTime = document.createElement('td');
      tdTime.className = 'radar-mono muted';
      tdTime.textContent = fmtTime(ev.timestampMs);

      const tdProv = document.createElement('td');
      const provBadge = element('span', 'telemetry-prov', `${meta.emblem} ${meta.label}`);
      provBadge.style.color = meta.color;
      tdProv.append(provBadge);

      const tdPhase = document.createElement('td');
      tdPhase.append(element('span', 'radar-phase-badge', phaseLabel(ev.phase)));

      const tdAct = document.createElement('td');
      const actLabel = ev.fileAction ? ev.fileAction.toUpperCase() : ev.commandSummary ? 'EXEC' : ev.toolName ? 'TOOL' : 'EVENT';
      tdAct.append(element('span', `ops-action-tag ops-act-${ev.fileAction || (ev.commandSummary ? 'exec' : 'tool')}`, actLabel));

      const tdTarget = document.createElement('td');
      tdTarget.className = 'radar-mono';
      tdTarget.textContent = ev.targetPath || (ev.commandSummary ? `$ ${ev.commandSummary}` : ev.toolName || ev.title || '—');

      const tdWs = document.createElement('td');
      tdWs.className = 'muted';
      tdWs.textContent = baseName(ev.workspacePath);
      tdWs.title = ev.workspacePath || '';

      tr.append(tdTime, tdProv, tdPhase, tdAct, tdTarget, tdWs);
      this.tbody.append(tr);
    }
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

function makeBarRow(label, count, max, color) {
  const row = element('div', 'telemetry-bar-row');
  const head = element('div', 'radar-card-row');
  head.append(element('span', '', label), element('span', 'radar-mono muted', String(count)));
  const track = element('div', 'telemetry-bar-track');
  const fill = element('div', 'telemetry-bar-fill');
  fill.style.width = `${Math.max(4, Math.round((count / max) * 100))}%`;
  fill.style.background = color;
  track.append(fill);
  row.append(head, track);
  return row;
}
