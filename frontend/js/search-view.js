/** Strictly read-only workspace search panel (match case, whole word, regex; zero replace). */
import { S } from './state.js';
import { api } from './api.js';
import { copyEditorPath, editorAbsolutePath, openFileEditor, openInTree } from './editor-view.js';
import { searchInDirectory, showContextMenu } from './tree-ops.js';
import { setiFileIcon, workspaceFileStatusClass } from './tree-view.js';
import { $, element, icon } from './dom.js';
import { t } from './i18n.js';

export function syncSearchInputs() {
  const set = (selector, value) => {
    const node = $(selector);
    if (node && node.value !== value) node.value = value;
  };
  set('#search-query', S.searchState.query);
  set('#search-include', S.searchState.include);
  set('#search-exclude', S.searchState.exclude);
}

function toggleSearchButton(selector, active) {
  const node = $(selector);
  if (!node) return;
  node.classList.toggle('active', active);
  node.setAttribute('aria-pressed', String(active));
}

export function updateSearchControls() {
  toggleSearchButton('#search-case', S.searchState.caseSensitive);
  toggleSearchButton('#search-word', S.searchState.wholeWord);
  toggleSearchButton('#search-regex', S.searchState.regex);
  const detailsToggle = $('#search-details-toggle');
  if (detailsToggle) detailsToggle.setAttribute('aria-expanded', String(S.searchState.detailsVisible));
  $('#search-details')?.classList.toggle('hidden', !S.searchState.detailsVisible);
}

function searchSummaryText(result) {
  if (!S.searchState.query.trim()) return '';
  if (!result) return t('search.searching', null, 'Buscando…');
  const files = result.totalFiles || 0;
  const matches = result.totalMatches || 0;
  const base = t('search.summary', { matches, files }, `${matches} resultado(s) en ${files} archivo(s)`);
  return result.truncated ? `${base} · ${t('search.truncated', null, 'límite alcanzado')}` : base;
}

function renderSearchSummary(result, error = '') {
  const summary = $('#search-summary');
  if (!summary) return;
  summary.classList.toggle('error', Boolean(error));
  summary.textContent = error || searchSummaryText(result);
}

function searchMatchPreview(match) {
  const span = element('span', 'search-match-text');
  const text = match.preview || '';
  const start = Math.max(0, Math.min(Number(match.matchColumn ?? match.column) || 0, text.length));
  const len = Math.max(1, Number(match.matchLength) || 1);
  const end = Math.max(start, Math.min(start + len, text.length));
  if (start > 0) span.append(document.createTextNode(text.slice(0, start)));
  span.append(element('mark', '', text.slice(start, end)));
  if (end < text.length) span.append(document.createTextNode(text.slice(end)));
  return span;
}

function searchFileNode(file) {
  const open = S.searchState.expanded.has(file.path);
  const stCls = workspaceFileStatusClass(file.path);
  const wrapper = element('div', `search-file${open ? ' open' : ''}${stCls ? ` ${stCls}` : ''}`);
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
  wrapper.append(head);

  if (open) {
    const list = element('div', 'search-matches');
    for (const match of file.matches) {
      const row = element('div', 'search-match');
      row.dataset.action = 'search-open';
      row.dataset.path = file.path;
      row.dataset.line = String(match.line);
      row.dataset.column = String(match.matchColumn ?? 0);
      row.dataset.matchLength = String(match.matchLength ?? 0);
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
  if (error || !result) return;
  if (!S.searchState.query.trim()) {
    root.append(element('p', 'search-empty', t('search.prompt', null, 'Escribe para buscar en todo el proyecto.')));
    return;
  }
  if (!result.files.length) {
    root.append(element('p', 'search-empty', t('search.empty', null, 'Sin resultados.')));
    return;
  }
  for (const file of result.files) root.append(searchFileNode(file));
}

export function showSearchFileContextMenu(event, filePath) {
  const parentDir = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : '';
  showContextMenu(event.clientX, event.clientY, [
    { label: t('inspector.openFile', null, 'Abrir archivo'), icon: 'file', onSelect: () => void openFileEditor(filePath) },
    { label: t('inspector.revealInTree', null, 'Revelar en Explorador'), icon: 'tree', onSelect: () => void openInTree(filePath) },
    parentDir ? { label: t('inspector.searchInDir', null, 'Buscar en carpeta contenedora…'), icon: 'search', onSelect: () => searchInDirectory(parentDir) } : null,
    null,
    { label: t('inspector.copyName', null, 'Copiar nombre'), icon: 'copy', onSelect: () => void copyEditorPath(filePath.split('/').pop() || filePath) },
    { label: t('inspector.copyPath', null, 'Copiar ruta'), icon: 'copy', onSelect: () => void copyEditorPath(editorAbsolutePath(filePath)) },
    { label: t('inspector.copyRelPath', null, 'Copiar ruta relativa'), icon: 'copy', onSelect: () => void copyEditorPath(filePath) },
  ]);
}

export function scheduleSearch(delay = 220) {
  if (S.searchDebounce) clearTimeout(S.searchDebounce);
  S.searchDebounce = setTimeout(() => { S.searchDebounce = null; void runSearch(); }, delay);
}

export async function runSearch() {
  const query = S.searchState.query;
  if (!query.trim()) {
    S.searchState.results = null;
    renderSearchResults(null);
    return;
  }
  const token = ++S.searchState.token;
  S.searchState.running = true;
  renderSearchSummary(null);
  const params = new URLSearchParams({ q: query });
  if (S.searchState.caseSensitive) params.set('case', '1');
  if (S.searchState.wholeWord) params.set('word', '1');
  if (S.searchState.regex) params.set('regex', '1');
  if (S.searchState.include.trim()) params.set('include', S.searchState.include.trim());
  if (S.searchState.exclude.trim()) params.set('exclude', S.searchState.exclude.trim());
  try {
    const result = await api(`/api/workspace/search?${params.toString()}`);
    if (token !== S.searchState.token) return;
    S.searchState.results = result;
    const present = new Set((result.files || []).map((file) => file.path));
    for (const path of [...S.searchState.expanded]) {
      if (!present.has(path)) S.searchState.expanded.delete(path);
    }
    if (result.files.length === 1) S.searchState.expanded.add(result.files[0].path);
    renderSearchResults(result);
  } catch (error) {
    if (token !== S.searchState.token) return;
    S.searchState.results = null;
    renderSearchResults(null, error.message);
  } finally {
    if (token === S.searchState.token) S.searchState.running = false;
  }
}

export function clearSearch() {
  S.searchState.query = '';
  S.searchState.results = null;
  S.searchState.expanded.clear();
  S.searchState.token += 1;
  S.searchState.running = false;
  const query = $('#search-query');
  if (query) query.value = '';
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

export function focusSearchInput() {
  const input = $('#search-query');
  if (!input) return;
  input.focus();
  input.select();
}
