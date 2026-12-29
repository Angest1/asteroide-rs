/** Editor find widget (SRP: in-file search only). */
import { S } from './state.js';
import { editorTab, setEditorSearchTarget, syncEditorScroll } from './editor-view.js';
import { $, element } from './dom.js';
import { t } from './i18n.js';

export function escapeRegex(string) {
  return String(string).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function getVisualColumn(text, col, tabSize = 4) {
  let visual = 0;
  const limit = Math.min(col, text.length);
  for (let i = 0; i < limit; i += 1) {
    if (text[i] === '\t') visual += tabSize - (visual % tabSize);
    else visual += 1;
  }
  return visual;
}

export function getVisualLength(text, startCol = 0, tabSize = 4) {
  let len = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\t') len += tabSize - ((startCol + len) % tabSize);
    else len += 1;
  }
  return len;
}

export function editorCharWidth() {
  const code = $('#editor-code');
  if (!code) return 7.8;
  const probe = element('span', '', 'M'.repeat(20));
  probe.style.cssText = 'position: absolute; visibility: hidden; pointer-events: none; white-space: pre;';
  code.append(probe);
  const width = probe.getBoundingClientRect().width / 20;
  probe.remove();
  return width > 0 ? width : 7.8;
}

/** Scroll the editor to a line and select the query match on it (used by search results). */

export function revealEditorLine(tab, lineNumber, column = 0, matchLength = 0) {
  const input = $('#editor-input');
  const scroll = $('#editor-scroll');
  if (!input || !scroll || tab.binary || tab.truncated) return;
  if (!scroll.clientHeight) {
    requestAnimationFrame(() => revealEditorLine(tab, lineNumber, column, matchLength));
    return;
  }
  const lines = tab.content.split('\n');
  const index = Math.min(Math.max(1, Number(lineNumber) || 1), lines.length) - 1;
  let start = 0;
  for (let i = 0; i < index; i += 1) start += lines[i].length + 1;
  const text = (lines[index] || '').replace(/\r$/, '');
  const requestedColumn = Number.isFinite(Number(column)) ? Math.max(0, Number(column)) : 0;
  const selectionStart = start + Math.min(requestedColumn, text.length);
  const requestedLength = Number.isFinite(Number(matchLength)) ? Math.max(0, Number(matchLength)) : 0;
  const selectionEnd = Math.min(start + text.length, selectionStart + requestedLength);

  // Compute horizontal metrics (accounting for tabs and left padding)
  const prefix = text.slice(0, Math.min(requestedColumn, text.length));
  const visualCol = getVisualColumn(prefix, prefix.length);
  const matchSub = text.slice(requestedColumn, requestedColumn + (requestedLength || 1));
  let visualMatchLen = getVisualLength(matchSub, visualCol);
  if (!visualMatchLen) visualMatchLen = 1;

  const charWidth = editorCharWidth();
  const matchLeft = 14 + visualCol * charWidth;
  const matchRight = matchLeft + visualMatchLen * charWidth;

  const targetScrollTop = Math.max(0, Math.round(12 + index * 20 - scroll.clientHeight / 3));
  let targetScrollLeft = 0;
  if (matchRight > scroll.clientWidth - 40 || matchLeft > scroll.clientWidth / 2) {
    targetScrollLeft = Math.max(0, Math.round(matchLeft - Math.max(60, Math.floor(scroll.clientWidth / 4))));
  }

  input.focus();
  try { input.setSelectionRange(selectionStart, selectionEnd); } catch { /* selection can fail for huge files */ }
  input.scrollTop = 0;
  input.scrollLeft = 0;
  scroll.scrollTop = targetScrollTop;
  scroll.scrollLeft = targetScrollLeft;
  setEditorSearchTarget(index + 1);
  syncEditorScroll();
}

/* ---------- editor find widget (Ctrl+F) ---------- */

export function openEditorFindWidget() {
  const tab = editorTab();
  if (!tab || tab.binary) return;
  S.editorFindState.open = true;
  const widget = $('#editor-find-widget');
  const toggleBtn = $('#editor-find-toggle');
  const input = $('#editor-find-query');
  const editorInput = $('#editor-input');
  widget?.classList.remove('hidden');
  toggleBtn?.classList.add('active');

  // If text is selected in the editor on a single line, use it as query
  if (editorInput) {
    const selStart = editorInput.selectionStart;
    const selEnd = editorInput.selectionEnd;
    if (selEnd > selStart) {
      const selectedText = editorInput.value.slice(selStart, selEnd);
      if (selectedText && !selectedText.includes('\n') && selectedText.length <= 150) {
        S.editorFindState.query = selectedText;
        if (input) input.value = selectedText;
      }
    }
  }

  updateEditorFindControls();
  runEditorFind({ selectMatch: true });
  if (input) {
    input.focus();
    input.select();
  }
}

export function closeEditorFindWidget() {
  if (!S.editorFindState.open) return;
  S.editorFindState.open = false;
  $('#editor-find-widget')?.classList.add('hidden');
  $('#editor-find-toggle')?.classList.remove('active');
  $('#editor-find-markers')?.replaceChildren();
  const countEl = $('#editor-find-count');
  if (countEl) { countEl.textContent = ''; countEl.classList.remove('no-results'); }
  const wrap = $('.editor-find-input-wrap');
  wrap?.classList.remove('has-error');

  // Return focus to editor input, preserving cursor and selection
  const editorInput = $('#editor-input');
  editorInput?.focus();
}

export function updateEditorFindControls() {
  const caseBtn = $('#editor-find-case');
  const wordBtn = $('#editor-find-word');
  const regexBtn = $('#editor-find-regex');
  if (caseBtn) {
    caseBtn.classList.toggle('active', S.editorFindState.caseSensitive);
    caseBtn.setAttribute('aria-pressed', String(S.editorFindState.caseSensitive));
  }
  if (wordBtn) {
    wordBtn.classList.toggle('active', S.editorFindState.wholeWord);
    wordBtn.setAttribute('aria-pressed', String(S.editorFindState.wholeWord));
  }
  if (regexBtn) {
    regexBtn.classList.toggle('active', S.editorFindState.regex);
    regexBtn.setAttribute('aria-pressed', String(S.editorFindState.regex));
  }
}

export function runEditorFind({ keepIndex = false, selectMatch = false } = {}) {
  const tab = editorTab();
  const countEl = $('#editor-find-count');
  const prevBtn = $('#editor-find-prev');
  const nextBtn = $('#editor-find-next');
  const wrap = $('.editor-find-input-wrap');
  const markersContainer = $('#editor-find-markers');
  if (!tab || tab.binary || !S.editorFindState.open) {
    markersContainer?.replaceChildren();
    return;
  }

  const query = S.editorFindState.query;
  wrap?.classList.remove('has-error');

  if (!query) {
    S.editorFindState.matches = [];
    S.editorFindState.currentIndex = -1;
    markersContainer?.replaceChildren();
    if (countEl) { countEl.textContent = ''; countEl.classList.remove('no-results'); }
    if (prevBtn) prevBtn.disabled = true;
    if (nextBtn) nextBtn.disabled = true;
    return;
  }

  const content = tab.content;
  let regex = null;
  try {
    let pattern;
    if (S.editorFindState.regex) {
      pattern = S.editorFindState.wholeWord ? `\\b(?:${query})\\b` : query;
    } else {
      const escaped = escapeRegex(query);
      pattern = S.editorFindState.wholeWord ? `\\b${escaped}\\b` : escaped;
    }
    regex = new RegExp(pattern, S.editorFindState.caseSensitive ? 'g' : 'gi');
  } catch {
    S.editorFindState.matches = [];
    S.editorFindState.currentIndex = -1;
    markersContainer?.replaceChildren();
    wrap?.classList.add('has-error');
    if (countEl) { countEl.textContent = t('editor.badRegex'); countEl.classList.add('no-results'); }
    if (prevBtn) prevBtn.disabled = true;
    if (nextBtn) nextBtn.disabled = true;
    return;
  }

  // Pre-calculate line offsets for fast character offset -> (line, col) lookup
  const lineOffsets = [0];
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] === '\n') lineOffsets.push(i + 1);
  }

  function offsetToLineCol(offset) {
    let low = 0, high = lineOffsets.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (lineOffsets[mid] <= offset) low = mid + 1;
      else high = mid - 1;
    }
    const lineIndex = Math.max(0, high);
    const colIndex = Math.max(0, offset - lineOffsets[lineIndex]);
    return { lineIndex, colIndex };
  }

  const matches = [];
  let m;
  while ((m = regex.exec(content)) !== null) {
    const start = m.index;
    const matchText = m[0];
    const matchLen = matchText.length;
    if (matchLen === 0) {
      regex.lastIndex += 1;
      continue;
    }
    const { lineIndex, colIndex } = offsetToLineCol(start);
    matches.push({
      start,
      end: start + matchLen,
      lineIndex,
      colIndex,
      length: matchLen,
      text: matchText,
    });
    if (matches.length >= 5000) break;
  }

  S.editorFindState.matches = matches;

  if (!matches.length) {
    S.editorFindState.currentIndex = -1;
    markersContainer?.replaceChildren();
    if (countEl) { countEl.textContent = t('editor.noResults'); countEl.classList.add('no-results'); }
    if (prevBtn) prevBtn.disabled = true;
    if (nextBtn) nextBtn.disabled = true;
    return;
  }

  if (prevBtn) prevBtn.disabled = false;
  if (nextBtn) nextBtn.disabled = false;

  const editorInput = $('#editor-input');
  const currentCursor = editorInput?.selectionStart ?? 0;
  if (keepIndex && S.editorFindState.currentIndex >= 0 && S.editorFindState.currentIndex < matches.length) {
    // Keep index if still in bounds
  } else {
    const foundIdx = matches.findIndex((item) => item.start >= currentCursor);
    S.editorFindState.currentIndex = foundIdx >= 0 ? foundIdx : 0;
  }

  renderEditorFindMarkers();
  updateEditorFindCount();

  if (selectMatch) {
    revealCurrentFindMatch();
  }
}

export function renderEditorFindMarkers() {
  const tab = editorTab();
  const markersContainer = $('#editor-find-markers');
  if (!tab || !markersContainer) return;

  markersContainer.replaceChildren();
  const { matches, currentIndex } = S.editorFindState;
  if (!matches.length) return;

  const lines = tab.content.split('\n');
  const charWidth = editorCharWidth();
  const fragment = document.createDocumentFragment();

  // Render up to 1000 markers for optimal rendering performance
  const limit = Math.min(matches.length, 1000);
  for (let i = 0; i < limit; i += 1) {
    const match = matches[i];
    if (match.text.includes('\n')) {
      const parts = match.text.split('\n');
      let curLine = match.lineIndex;
      let curCol = match.colIndex;
      for (let p = 0; p < parts.length; p += 1) {
        const pText = (lines[curLine] || '').replace(/\r$/, '');
        const pSub = parts[p].replace(/\r$/, '');
        const vCol = getVisualColumn(pText, curCol);
        const vLen = getVisualLength(pSub, vCol);
        const m = element('div', `editor-find-match${i === currentIndex ? ' current' : ''}`);
        m.style.top = `${12 + curLine * 20}px`;
        m.style.left = `${14 + vCol * charWidth}px`;
        m.style.width = `${Math.max(charWidth, vLen * charWidth)}px`;
        m.style.height = '20px';
        fragment.append(m);
        curLine += 1;
        curCol = 0;
      }
    } else {
      const lineText = (lines[match.lineIndex] || '').replace(/\r$/, '');
      const visualCol = getVisualColumn(lineText, match.colIndex);
      const matchSub = lineText.slice(match.colIndex, match.colIndex + match.length);
      const visualLen = getVisualLength(matchSub, visualCol);

      const marker = element('div', `editor-find-match${i === currentIndex ? ' current' : ''}`);
      marker.style.top = `${12 + match.lineIndex * 20}px`;
      marker.style.left = `${14 + visualCol * charWidth}px`;
      marker.style.width = `${Math.max(charWidth, visualLen * charWidth)}px`;
      marker.style.height = '20px';
      fragment.append(marker);
    }
  }
  markersContainer.append(fragment);
}

export function updateEditorFindCount() {
  const countEl = $('#editor-find-count');
  if (!countEl) return;
  const { matches, currentIndex } = S.editorFindState;
  if (!matches.length) {
    countEl.textContent = t('editor.noResults');
    countEl.classList.add('no-results');
  } else {
    countEl.textContent = t('common.nOfTotal', { n: currentIndex + 1, total: matches.length });
    countEl.classList.remove('no-results');
  }
}

export function revealCurrentFindMatch() {
  const tab = editorTab();
  const scroll = $('#editor-scroll');
  const input = $('#editor-input');
  const { matches, currentIndex } = S.editorFindState;
  if (!tab || !scroll || !input || currentIndex < 0 || currentIndex >= matches.length) return;

  const match = matches[currentIndex];
  const lines = tab.content.split('\n');
  const lineText = (lines[match.lineIndex] || '').replace(/\r$/, '');
  const visualCol = getVisualColumn(lineText, match.colIndex);
  const matchSub = lineText.slice(match.colIndex, match.colIndex + Math.min(match.length, lineText.length - match.colIndex));
  const visualLen = getVisualLength(matchSub, visualCol);
  const charWidth = editorCharWidth();

  const matchLeft = 14 + visualCol * charWidth;
  const matchRight = matchLeft + Math.max(charWidth, visualLen * charWidth);

  const targetScrollTop = Math.max(0, Math.round(12 + match.lineIndex * 20 - scroll.clientHeight / 3));
  let targetScrollLeft = 0;
  if (matchRight > scroll.clientWidth - 40 || matchLeft > scroll.clientWidth / 2) {
    targetScrollLeft = Math.max(0, Math.round(matchLeft - Math.max(60, Math.floor(scroll.clientWidth / 4))));
  }

  // Update current marker in DOM
  const markers = $('#editor-find-markers');
  if (markers) {
    const prevCurrent = markers.querySelector('.editor-find-match.current');
    if (prevCurrent) prevCurrent.classList.remove('current');
    const newCurrent = markers.children[currentIndex];
    if (newCurrent) newCurrent.classList.add('current');
  }

  scroll.scrollTop = targetScrollTop;
  scroll.scrollLeft = targetScrollLeft;
  input.scrollTop = 0;
  input.scrollLeft = 0;
  syncEditorScroll();

  try {
    input.setSelectionRange(match.start, match.end);
  } catch { /* ignore */ }
  input.scrollTop = 0;
  input.scrollLeft = 0;
}

export function editorFindNext() {
  const { matches } = S.editorFindState;
  if (!matches.length) return;
  S.editorFindState.currentIndex = (S.editorFindState.currentIndex + 1) % matches.length;
  updateEditorFindCount();
  revealCurrentFindMatch();
}

export function editorFindPrev() {
  const { matches } = S.editorFindState;
  if (!matches.length) return;
  S.editorFindState.currentIndex = (S.editorFindState.currentIndex - 1 + matches.length) % matches.length;
  updateEditorFindCount();
  revealCurrentFindMatch();
}

/** Reopen the files that were on screen before a reload; files that no longer exist are dropped silently. */
