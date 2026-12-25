/** Workspace search panel (SRP: search and replace UI only). */
import { S } from './state.js';
import { api, post } from './api.js';
import { copyEditorPath, editorAbsolutePath, openFileEditor, openInTree, reloadEditorTabs } from './editor-view.js';
import { refreshGitIfVisible } from './git-ops.js';
import { revealInFileExplorer, searchInDirectory, showContextMenu } from './tree-ops.js';
import { refreshTree, setiFileIcon, workspaceFileStatusClass } from './tree-view.js';
import { showNotice } from './ui.js';
import { confirmDialog } from './confirm.js';
import { $, element, icon } from './dom.js';
import { statusClass } from './format.js';

export function searchFlags() {
  return {
    caseSensitive: S.searchState.caseSensitive,
    wholeWord: S.searchState.wholeWord,
    regex: S.searchState.regex,
    preserveCase: S.searchState.preserveCase,
    changedOnly: S.searchState.changedOnly,
    include: S.searchState.include,
    exclude: S.searchState.exclude,
  };
}

export function syncSearchInputs() {
  const set = (selector, value) => { const node = $(selector); if (node && node.value !== value) node.value = value; };
  set('#search-query', S.searchState.query);
  set('#search-replacement', S.searchState.replacement);
  set('#search-include', S.searchState.include);
  set('#search-exclude', S.searchState.exclude);
}

export function toggleSearchButton(selector, active) {
  const node = $(selector);
  if (!node) return;
  node.classList.toggle('active', active);
  node.setAttribute('aria-pressed', String(active));
}

export function updateSearchControls() {
  toggleSearchButton('#search-case', S.searchState.caseSensitive);
  toggleSearchButton('#search-word', S.searchState.wholeWord);
  toggleSearchButton('#search-regex', S.searchState.regex);
  toggleSearchButton('#search-preserve-case', S.searchState.preserveCase);
  toggleSearchButton('#search-changed', S.searchState.changedOnly);
  const replaceToggle = $('#search-replace-toggle');
  if (replaceToggle) { replaceToggle.classList.toggle('active', S.searchState.replaceVisible); replaceToggle.setAttribute('aria-pressed', String(S.searchState.replaceVisible)); }
  const detailsToggle = $('#search-details-toggle');
  if (detailsToggle) detailsToggle.setAttribute('aria-expanded', String(S.searchState.detailsVisible));
  $('#search-replace-row')?.classList.toggle('hidden', !S.searchState.replaceVisible);
  $('#search-details')?.classList.toggle('hidden', !S.searchState.detailsVisible);
  const changed = $('#search-changed');
  if (changed) {
    const disabled = !S.selectedTaskId;
    changed.disabled = disabled;
    changed.title = disabled ? 'Selecciona una tarea para buscar solo en sus archivos modificados' : 'Buscar solo en los archivos modificados de esta tarea';
  }
  const replaceAll = $('#search-replace-all');
  if (replaceAll) replaceAll.disabled = !S.searchState.query.trim();
}

export function searchSummaryText(result) {
  if (!S.searchState.query.trim()) return '';
  if (!result) return 'Buscando…';
  const files = result.totalFiles || 0;
  const matches = result.totalMatches || 0;
  const base = `${matches} resultado(s) en ${files} archivo(s)`;
  return result.truncated ? `${base} · límite alcanzado` : base;
}

export function renderSearchSummary(result, error = '') {
  const summary = $('#search-summary');
  if (!summary) return;
  summary.classList.toggle('error', !!error);
  summary.textContent = error || searchSummaryText(result);
}

/** Safe preview: the match is inserted as a `<mark>` between the plain-text halves. */

export function searchMatchPreview(match) {
  const span = element('span', 'search-match-text');
  const text = match.preview || '';
  const start = Math.max(0, Math.min(Number(match.column) || 0, text.length));
  const end = Math.max(start, Math.min(Number(match.endColumn) || start, text.length));
  if (start > 0) span.append(document.createTextNode(text.slice(0, start)));
  const mark = element('mark', '', text.slice(start, end));
  span.append(mark);
  if (end < text.length) span.append(document.createTextNode(text.slice(end)));
  return span;
}

export function searchFileNode(file) {
  const open = S.searchState.expanded.has(file.path);
  const statusClass = workspaceFileStatusClass(file.path);
  const wrapper = element('div', `search-file${open ? ' open' : ''}${statusClass ? ` ${statusClass}` : ''}`);
  const head = element('div', 'search-file-head');
  head.dataset.action = 'search-toggle-file';
  head.dataset.path = file.path;
  head.title = file.path;
  head.append(icon('chevron-right', 'search-file-chevron'));
  const name = element('span', 'search-file-name');
  const slash = file.path.lastIndexOf('/');
  if (slash >= 0) name.append(element('span', 'search-file-dir', `${file.path.slice(0, slash + 1)}`));
  name.append(document.createTextNode(file.path.slice(slash + 1)));
  head.append(setiFileIcon(file.path.slice(slash + 1)), name, element('span', 'search-file-count', String(file.matchCount)));
  if (S.searchState.replaceVisible) {
    const replaceBtn = element('button', 'search-file-replace');
    replaceBtn.type = 'button';
    replaceBtn.dataset.action = 'search-replace-file';
    replaceBtn.dataset.path = file.path;
    replaceBtn.title = 'Reemplazar en este archivo';
    replaceBtn.setAttribute('aria-label', `Reemplazar en ${file.path}`);
    replaceBtn.append(icon('replace'));
    head.append(replaceBtn);
  }
  wrapper.append(head);
  if (open) {
    const list = element('div', 'search-matches');
    for (const match of file.matches) {
      const row = element('div', 'search-match');
      row.dataset.action = 'search-open';
      row.dataset.path = file.path;
      row.dataset.line = String(match.line);
      row.dataset.column = String(match.matchColumn ?? 0);
      row.dataset.matchLength = String(match.matchLength ?? Math.max(0, (match.endColumn ?? 0) - (match.column ?? 0)));
      row.tabIndex = 0;
      row.setAttribute('role', 'button');
      row.title = `${file.path}:${match.line}`;
      row.append(element('span', 'search-match-line', String(match.line)), searchMatchPreview(match));
      list.append(row);
    }
    wrapper.append(list);
  }
  return wrapper;
}

export function renderSearchResults(result, error = '') {
  const root = $('#search-results');
  if (!root) return;
  renderSearchSummary(result, error);
  root.replaceChildren();
  if (error) return;
  if (!result) return;
  if (!S.searchState.query.trim()) { root.append(element('p', 'search-empty', 'Escribe para buscar en todo el proyecto.')); return; }
  if (!result.files.length) { root.append(element('p', 'search-empty', 'Sin resultados.')); return; }
  for (const file of result.files) root.append(searchFileNode(file));
}

export function showSearchFileContextMenu(event, filePath) {
  const parentDir = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : '';
  showContextMenu(event.clientX, event.clientY, [
    { label: 'Abrir archivo', icon: 'file', onSelect: () => void openFileEditor(filePath) },
    { label: 'Revelar en el explorador de archivos', icon: 'folder', onSelect: () => void revealInFileExplorer(filePath) },
    { label: 'Revelar en vista Explorador', icon: 'tree', onSelect: () => void openFileEditor(filePath).then(() => openInTree(filePath)) },
    parentDir ? { label: 'Buscar en carpeta contenedora…', icon: 'search', onSelect: () => searchInDirectory(parentDir) } : null,
    null,
    { label: 'Copiar nombre', icon: 'copy', onSelect: () => void copyEditorPath(filePath.split('/').pop() || filePath) },
    { label: 'Copiar ruta', icon: 'copy', onSelect: () => void copyEditorPath(editorAbsolutePath(filePath)) },
    { label: 'Copiar ruta relativa', icon: 'copy', onSelect: () => void copyEditorPath(filePath) },
  ]);
}

export function scheduleSearch(delay = 220) {
  if (S.searchDebounce) clearTimeout(S.searchDebounce);
  S.searchDebounce = setTimeout(() => { S.searchDebounce = null; void runSearch(); }, delay);
}

export async function runSearch() {
  const query = S.searchState.query;
  if (!query.trim()) { S.searchState.results = null; renderSearchResults(null); return; }
  const token = ++S.searchState.token;
  S.searchState.running = true;
  renderSearchSummary(null);
  const params = new URLSearchParams({ q: query });
  if (S.selectedTaskId) params.set('taskId', S.selectedTaskId);
  if (S.searchState.caseSensitive) params.set('case', '1');
  if (S.searchState.wholeWord) params.set('word', '1');
  if (S.searchState.regex) params.set('regex', '1');
  if (S.searchState.changedOnly) params.set('changed', '1');
  if (S.searchState.include.trim()) params.set('include', S.searchState.include.trim());
  if (S.searchState.exclude.trim()) params.set('exclude', S.searchState.exclude.trim());
  try {
    const result = await api(`/api/workspace/search?${params.toString()}`);
    if (token !== S.searchState.token) return;
    S.searchState.results = result;
    const present = new Set((result.files || []).map((file) => file.path));
    for (const path of [...S.searchState.expanded]) if (!present.has(path)) S.searchState.expanded.delete(path);
    renderSearchResults(result);
    // Expand a single file automatically so the first hits are visible without an extra click.
    if (result.files.length === 1 && !S.searchState.expanded.has(result.files[0].path)) {
      S.searchState.expanded.add(result.files[0].path);
      renderSearchResults(result);
    }
  } catch (error) {
    if (token !== S.searchState.token) return;
    S.searchState.results = null;
    renderSearchResults(null, error.message || 'No se pudo buscar.');
  } finally {
    if (token === S.searchState.token) S.searchState.running = false;
  }
}

export function clearSearch() {
  S.searchState.query = '';
  S.searchState.replacement = '';
  S.searchState.results = null;
  S.searchState.expanded.clear();
  S.searchState.token += 1;
  S.searchState.running = false;
  const query = $('#search-query'); if (query) query.value = '';
  const replacement = $('#search-replacement'); if (replacement) replacement.value = '';
  renderSearchResults(null);
  updateSearchControls();
}

export async function openSearchMatch(path, line, column = 0, matchLength = 0) {
  await openFileEditor(path, {
    revealLine: Number(line),
    revealColumn: Number(column),
    matchLength: Number(matchLength),
  });
}

export async function replaceSearch(paths = null) {
  const query = S.searchState.query.trim();
  if (!query) { showNotice('Escribe un texto para buscar.', true); return; }
  const target = paths && paths.length ? (paths.length === 1 ? `«${paths[0]}»` : `${paths.length} archivos`) : 'todo el proyecto';
  const ok = await confirmDialog({
    eyebrow: 'REEMPLAZAR', title: '¿Reemplazar coincidencias?',
    message: `Se reemplazarán las coincidencias en ${target}.`,
    detail: `Buscar: ${query}\nReemplazar: ${S.searchState.replacement || '(vacío)'}`,
    confirmText: 'Reemplazar', cancelText: 'Cancelar', variant: 'warning', iconName: 'replace',
  });
  if (!ok) return;
  try {
    const result = await post('/api/workspace/search/replace', {
      taskId: S.selectedTaskId || null, query, replacement: S.searchState.replacement, ...searchFlags(), paths: paths ?? null,
    });
    showNotice(`Reemplazos: ${result.replacements} en ${result.filesChanged} archivo(s).`);
    await reloadEditorTabs({ paths: (result.files || []).map((file) => file.path) });
    refreshGitIfVisible();
    refreshTree();
    await runSearch();
  } catch (error) { showNotice(error.message, true); }
}

export function focusSearchInput() {
  const input = $('#search-query');
  if (!input) return;
  input.focus();
  input.select();
}

/** One place that turns a task into the label, colour, and tooltip shown for its state anywhere in the UI. */
