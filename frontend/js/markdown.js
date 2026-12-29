/**
 * Safe markdown renderer. Builds DOM nodes directly from text and never uses innerHTML on user content,
 * so agent output and artifacts stay untrusted. Extracted from the app shell so it can be unit-tested in isolation.
 */
import { element, button, icon } from './dom.js';
import { getActiveLocale, t } from './i18n.js';

const INLINE_PATTERN = /(`+)([\s\S]*?[^`])\1(?!`)|\*\*([^*]+?)\*\*|__([^_]+?)__|\*([^*\s][^*]*?)\*|(?<![\w])_([^_\s][^_]*?)_(?![\w])|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>)\]]+[^\s<>)\].,;:!?'"])/g;

function appendInline(parent, text) {
  // Pathological single lines (minified output, dumps) are shown verbatim instead of being scanned by the inline regex.
  if (text.length > 2000) { parent.append(text); return; }
  let last = 0;
  // A fresh regex per call: nested calls (bold inside a list item) would otherwise reset a shared lastIndex and loop forever.
  const pattern = new RegExp(INLINE_PATTERN.source, 'g');
  let match;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) parent.append(text.slice(last, match.index));
    if (match[2] !== undefined) parent.append(element('code', 'inline-code', match[2].trim()));
    else if (match[3] !== undefined || match[4] !== undefined) { const strong = element('strong'); appendInline(strong, match[3] ?? match[4]); parent.append(strong); }
    else if (match[5] !== undefined || match[6] !== undefined) { const em = element('em'); appendInline(em, match[5] ?? match[6]); parent.append(em); }
    else if (match[7] !== undefined) { parent.append(link(match[8], match[7], true)); }
    else if (match[9] !== undefined) parent.append(link(match[9], match[9], true));
    last = match.index + match[0].length;
  }
  if (last < text.length) parent.append(text.slice(last));
}

function link(href, label, plain = false) {
  const anchor = element('a', 'md-link');
  anchor.href = href; anchor.target = '_blank'; anchor.rel = 'noopener noreferrer';
  // A bare URL is its own label; re-scanning it for links would recurse forever.
  if (plain) anchor.textContent = label; else appendInline(anchor, label.replace(/https?:\/\/\S+/g, (url) => url));
  return anchor;
}

function inlineWithBreaks(parent, lines) {
  lines.forEach((line, index) => {
    if (index) parent.append(document.createElement('br'));
    appendInline(parent, line);
  });
}

/** A fenced block names its target file after the language (```ts src/a.ts) or in a first-line comment. */
function targetPath(code, hint) {
  const clean = (value) => (value && !/\.\.|^[/\\]|^[A-Za-z]:/.test(value) && /\.\w{1,8}$/.test(value) ? value.replaceAll('\\', '/') : '');
  return clean(hint) || clean(/^(?:\/\/|#|--|\/\*)\s*(?:file(?:name)?:\s*)?([\w./\\-]+)\s*(?:\*\/)?\s*$/i.exec(code.split('\n', 1)[0])?.[1]);
}

function codeBlock(language, code, hint) {
  const wrapper = element('div', 'code-block');
  const head = element('div', 'code-head');
  head.append(element('span', 'code-lang', language || t('markdown.plainText')));
  const path = targetPath(code, hint);
  if (path) {
    const apply = button(t('markdown.apply'), 'apply-code', 'code-copy code-apply');
    apply.dataset.path = path;
    apply.title = t('markdown.applyTitle', { path });
    head.append(element('span', 'code-path', path), apply);
  }
  head.append(button(typeof icon === 'function' ? [icon('copy'), ` ${t('common.copy')}`] : t('common.copy'), 'copy-code', 'code-copy'));
  const pre = element('pre'); const inner = element('code', '', code);
  pre.append(inner); wrapper.append(head, pre);
  return wrapper;
}

const FENCE = /^\s*(```+|~~~+)\s*([\w+#.-]*)(?::|\s+)?([^\s`]*)\s*$/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const TABLE_DIVIDER = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function splitRow(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
}

function startsBlock(line, next) {
  return FENCE.test(line) || HEADING.test(line) || RULE.test(line) || /^\s*>/.test(line) || LIST_ITEM.test(line)
    || (line.includes('|') && next !== undefined && TABLE_DIVIDER.test(next));
}

const MAX_MARKDOWN_CHARS = 60000;

function renderMarkdown(source) {
  const fragment = document.createDocumentFragment();
  if (source.length > MAX_MARKDOWN_CHARS) {
    fragment.append(element('p', 'md-paragraph', t('markdown.tooLong', { count: source.length.toLocaleString(getActiveLocale()) })));
    fragment.append(element('pre', 'reasoning-content', source));
    return fragment;
  }
  const lines = String(source).replace(/\r\n?/g, '\n').split('\n');
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const fence = line.match(FENCE);
    if (fence) {
      const marker = fence[1]; const body = [];
      index += 1;
      while (index < lines.length && !lines[index].trim().startsWith(marker)) { body.push(lines[index]); index += 1; }
      index += 1;
      fragment.append(codeBlock(fence[2], body.join('\n'), fence[3]));
      continue;
    }
    if (!line.trim()) { index += 1; continue; }
    const heading = line.match(HEADING);
    if (heading) {
      const node = element(`h${Math.min(6, heading[1].length + 1)}`, 'md-heading');
      appendInline(node, heading[2]); fragment.append(node); index += 1; continue;
    }
    if (RULE.test(line)) { fragment.append(element('hr', 'md-rule')); index += 1; continue; }
    if (/^\s*>/.test(line)) {
      const quote = [];
      while (index < lines.length && /^\s*>/.test(lines[index])) { quote.push(lines[index].replace(/^\s*>\s?/, '')); index += 1; }
      const node = element('blockquote', 'md-quote');
      node.append(renderMarkdown(quote.join('\n'))); fragment.append(node); continue;
    }
    if (LIST_ITEM.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const list = element(ordered ? 'ol' : 'ul', 'md-list');
      let current = null;
      while (index < lines.length && (LIST_ITEM.test(lines[index]) || (/^\s{2,}\S/.test(lines[index]) && current))) {
        const item = lines[index].match(LIST_ITEM);
        if (item) {
          const depth = item[1].replace(/\t/g, '  ').length;
          if (depth >= 2 && current) {
            let nested = current.querySelector(':scope > ul, :scope > ol');
            if (!nested) { nested = element(/^\d/.test(item[2]) ? 'ol' : 'ul', 'md-list'); current.append(nested); }
            const nestedItem = element('li'); appendInline(nestedItem, item[3]); nested.append(nestedItem);
          } else { current = element('li'); appendInline(current, item[3]); list.append(current); }
        } else { current.append(document.createElement('br')); appendInline(current, lines[index].trim()); }
        index += 1;
      }
      fragment.append(list); continue;
    }
    if (line.includes('|') && index + 1 < lines.length && TABLE_DIVIDER.test(lines[index + 1])) {
      const table = element('table', 'md-table'); const head = element('thead'); const body = element('tbody');
      const headRow = element('tr');
      for (const cell of splitRow(line)) { const th = element('th'); appendInline(th, cell); headRow.append(th); }
      head.append(headRow); index += 2;
      while (index < lines.length && lines[index].includes('|') && lines[index].trim()) {
        const row = element('tr');
        for (const cell of splitRow(lines[index])) { const td = element('td'); appendInline(td, cell); row.append(td); }
        body.append(row); index += 1;
      }
      table.append(head, body);
      const scroll = element('div', 'table-scroll'); scroll.append(table); fragment.append(scroll); continue;
    }
    const paragraph = [];
    while (index < lines.length && lines[index].trim() && (paragraph.length === 0 || !startsBlock(lines[index], lines[index + 1]))) {
      paragraph.push(lines[index]); index += 1;
    }
    const node = element('p', 'md-paragraph');
    inlineWithBreaks(node, paragraph); fragment.append(node);
  }
  return fragment;
}

/* ---------- configuration panel (flow / agents) ---------- */

export { renderMarkdown };
