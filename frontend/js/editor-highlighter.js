export const LANGUAGE_BY_EXT = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  json: 'json', jsonc: 'json', html: 'xml', htm: 'xml', xml: 'xml', svg: 'xml', vue: 'xml',
  css: 'css', scss: 'scss', less: 'less', md: 'markdown', markdown: 'markdown',
  py: 'python', sh: 'bash', bash: 'bash', zsh: 'bash', yml: 'yaml', yaml: 'yaml',
  toml: 'ini', ini: 'ini', cfg: 'ini', conf: 'ini', go: 'go', rs: 'rust', java: 'java',
  cs: 'csharp', sql: 'sql', diff: 'diff', patch: 'diff', dockerfile: 'dockerfile',
  rb: 'ruby', php: 'php', c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp',
  kt: 'kotlin', swift: 'swift', lua: 'lua', r: 'r', pl: 'perl', make: 'makefile',
};

export function languageFor(name) {
  const base = String(name || '').toLowerCase();
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'dockerfile';
  const ext = base.includes('.') ? base.split('.').pop() : '';
  return LANGUAGE_BY_EXT[ext] || 'plaintext';
}

export function highlightCode(code, language) {
  const hljs = window.hljs;
  if (!hljs) {
    return String(code).replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[char]));
  }
  const lang = language && language !== 'plaintext' && hljs.getLanguage(language) ? language : 'plaintext';
  try {
    return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
  } catch {
    return String(code).replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[char]));
  }
}
