import { element } from './dom.js';
import { t } from './i18n.js';

export function createDiffCodeViewer(file) {
  const viewer = element('div', 'diff-code-viewer');
  if (file.hunks && file.hunks.length > 0) {
    for (const hunk of file.hunks) {
      const hunkHeader = element('div', 'diff-line line-hunk', hunk.header || `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
      viewer.append(hunkHeader);

      for (const line of hunk.lines) {
        const isAdd = line.type === 'add' || line.type === 'addition';
        const isDel = line.type === 'del' || line.type === 'deletion';
        const lineClass = isAdd ? 'line-add' : isDel ? 'line-del' : 'line-ctx';
        const lineRow = element('div', `diff-line ${lineClass}`);
        const oldNum = element('span', 'diff-ln', line.oldLineNumber !== undefined ? String(line.oldLineNumber) : '');
        const newNum = element('span', 'diff-ln', line.newLineNumber !== undefined ? String(line.newLineNumber) : '');
        const sign = element('span', 'diff-sign', isAdd ? '+' : isDel ? '-' : ' ');
        const textContent = line.text ?? line.content ?? '';
        const content = element('span', 'diff-content', textContent);
        lineRow.append(oldNum, newNum, sign, content);
        viewer.append(lineRow);
      }
    }
  } else if (file.latestDiff) {
    const rawLines = file.latestDiff.split(/\r?\n/);
    let oldLn = 1;
    let newLn = 1;
    for (const rawLine of rawLines) {
      if (rawLine.startsWith('@@')) {
        viewer.append(element('div', 'diff-line line-hunk', rawLine));
      } else if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
        const lineRow = element('div', 'diff-line line-add');
        lineRow.append(element('span', 'diff-ln', ''), element('span', 'diff-ln', String(newLn++)), element('span', 'diff-sign', '+'), element('span', 'diff-content', rawLine.slice(1)));
        viewer.append(lineRow);
      } else if (rawLine.startsWith('-') && !rawLine.startsWith('---')) {
        const lineRow = element('div', 'diff-line line-del');
        lineRow.append(element('span', 'diff-ln', String(oldLn++)), element('span', 'diff-ln', ''), element('span', 'diff-sign', '-'), element('span', 'diff-content', rawLine.slice(1)));
        viewer.append(lineRow);
      } else if (rawLine.startsWith(' ')) {
        const lineRow = element('div', 'diff-line line-ctx');
        lineRow.append(element('span', 'diff-ln', String(oldLn++)), element('span', 'diff-ln', String(newLn++)), element('span', 'diff-sign', ' '), element('span', 'diff-content', rawLine.slice(1)));
        viewer.append(lineRow);
      }
    }
  } else {
    viewer.append(element('div', 'diff-empty-viewer', t('editor.noDiffOrBinary')));
  }
  return viewer;
}

export function diffPredominant(file) {
  if (!file) return 'neutral';
  if ((file.additions || 0) > (file.deletions || 0)) return 'add';
  if ((file.deletions || 0) > (file.additions || 0)) return 'del';
  if (file.status === 'added') return 'add';
  if (file.status === 'deleted') return 'del';
  return 'neutral';
}

export function fileStatusClass(file) {
  const status = String(file?.status || '').toLowerCase();
  if (status.includes('conflict')) return 'conflicted';
  if (status.includes('untrack') || status === 'added' || status === 'add') return 'added';
  if (status.includes('delete') || status === 'deleted' || status === 'del') return 'deleted';
  if (status.includes('modify') || status === 'modified' || status === 'change') return 'modified';
  return '';
}
