/**
 * Short name of a command whose agent gave none: what it does and to what, read from its own text.
 * It only names what is written there; the whole command is always one click away.
 */
import { getLocale, t } from './i18n.js';

const MAX_TEXT = 20_000;
const MAX_TARGET = 48;

const READ = new Set(['cat', 'head', 'tail', 'less', 'more', 'bat', 'type', 'wc', 'get-content', 'gc']);
const SEARCH = new Set(['grep', 'rg', 'egrep', 'fgrep', 'findstr', 'select-string', 'sls']);
const LIST = new Set(['ls', 'dir', 'tree', 'get-childitem', 'gci', 'find', 'fd']);
const REMOVE = new Set(['rm', 'del', 'rmdir', 'remove-item']);
const COPY = new Set(['cp', 'mv', 'copy', 'move', 'copy-item', 'move-item']);
const WRITE = new Set(['tee', 'set-content', 'out-file', 'add-content', 'touch', 'new-item']);
const FETCH = new Set(['curl', 'wget', 'invoke-webrequest', 'invoke-restmethod', 'iwr', 'irm']);
/** Preparation: it says nothing about the purpose, so it only counts when there is nothing else. */
const QUIET = new Set(['cd', 'set-location', 'pushd', 'popd', 'export', 'set', 'unset', 'source', '.', 'echo', 'printf', 'write-output', 'write-host', 'sleep', 'start-sleep', 'mkdir', 'true', 'false', 'wait', 'date', 'pwd', 'exit', 'break', 'continue', 'local', 'read', 'shift', 'trap', 'test', '[', '[[', 'for', 'foreach', 'case', 'esac', 'done', 'fi', '}', 'kill']);
const LEAD = new Set(['do', 'then', 'else', 'if', 'elif', 'while', 'until', '!', '{', '(', '&', 'sudo', 'time', 'nohup', 'exec', 'command', 'env', 'npx', 'xargs']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'pwsh', 'powershell', 'cmd']);
const RUNTIMES = new Set(['python', 'python3', 'py', 'node', 'deno', 'bun', 'ruby', 'perl', 'php', 'tsx', 'ts-node']);
/** Tools whose second word says what they do: `git status`, `cargo test`. */
const WITH_SUBCOMMAND = new Set(['git', 'gh', 'cargo', 'npm', 'pnpm', 'yarn', 'docker', 'kubectl', 'go', 'dotnet', 'uv', 'pip', 'claude', 'codex', 'agy', 'rustup', 'winget', 'make', 'bun', 'deno', 'terraform']);
/** Options that take the next word, for the tools where that word could pass for a file. */
const TAKES_VALUE = { search: /^-(?:[ABCmefgt]|-type|-glob)$/, read: /^-(?:[nc]|TotalCount|Tail|Encoding)$/i };
/** The server cuts a very long command and says so in it. */
const CUT_MARK = /\s*\[output truncated\]\s*$/;

/** More weight, more telling: what changes something goes before what only looks. */
const WEIGHT = { remove: 5, write: 5, run: 4, script: 4, copy: 3, fetch: 3, search: 2, read: 2, list: 1 };

/** Statements of a shell text, without the bodies of its here-documents. */
function statements(text) {
  const out = [];
  const ends = [];
  let cur = '';
  let quote = '';
  let piped = false;
  const push = (nextPiped = false) => {
    if (cur.trim()) out.push({ text: cur.trim(), piped });
    cur = '';
    piped = nextPiped;
  };
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      cur += c;
      if (c === '\\' && quote === '"' && i + 1 < text.length) cur += text[(i += 1)];
      else if (c === quote) quote = '';
      continue;
    }
    const doc = c === '<' && /^<<-?\s*(['"]?)(\w+)\1/.exec(text.slice(i, i + 80));
    if (doc && text[i - 1] !== '<') {
      ends.push(doc[2]);
      cur += ' <<doc ';
      i += doc[0].length - 1;
    } else if (c === '"' || c === "'") {
      quote = c;
      cur += c;
    } else if (c === '\\' && text[i + 1] === '\n') {
      i += 1;
    } else if (c === '#' && /^$|\s/.test(text[i - 1] || '')) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i += 1;
    } else if (c === '\n') {
      push();
      while (ends.length) {
        const end = new RegExp(`^\\s*${ends.shift()}\\s*$`, 'm').exec(text.slice(i + 1));
        // Without its end mark, the rest is all part of the document.
        if (!end) return out;
        i += end.index + end[0].length;
      }
    } else if (c === ';') push();
    else if (c === '|' || c === '&') {
      const twice = text[i + 1] === c;
      if (c === '&' && !twice && (/[<>]/.test(text[i - 1] || '') || !cur.trim() || text[i + 1] === '>')) cur += c;
      else {
        if (twice) i += 1;
        push(c === '|' && !twice);
      }
    } else cur += c;
  }
  push();
  return out;
}

function words(statement) {
  return (statement.match(/(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s"'])+/g) || []).map((w) => w.replace(/"((?:\\.|[^"\\])*)"|'([^']*)'/g, (_, a, b) => a ?? b));
}

const base = (path) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;
const program = (word) => base(word).toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, '');
const cut = (text) => (text.length > MAX_TARGET ? `${text.slice(0, MAX_TARGET - 1).trimEnd()}…` : text);
/** A name to show: a bare variable says nothing. */
const named = (word) => {
  const name = base(word);
  return !name || /^[.$*-]/.test(name.replace(/^\.(?=\w)/, '')) ? '' : cut(name);
};

function describe({ text, piped }, depth) {
  // `2>&1` and the like go to nowhere useful; a real file does.
  const writes = /(?:^|[^0-9&>])>>?\s*("[^"]+"|'[^']+'|[^\s&|;>]+)/.exec(text.replace(/\d?>&\d|&>\S*|\d?>\s*\/dev\/null|\d>\s*\S+/g, ' '));
  const all = words(text.replace(/\d?>>?\s*&?\S+/g, ' ')).filter((w) => w !== '<<doc');
  let list = all;
  while (list.length) {
    const word = list[0];
    if (LEAD.has(word.toLowerCase()) || /^\$?[\w:]+=/.test(word)) list = list.slice(1);
    else if (/^\$[\w:]+$/.test(word) && list[1] === '=') list = list.slice(2);
    else if (program(word) === 'timeout') list = list.slice(1 + list.slice(1).findIndex((w) => /^\d/.test(w)) + 1);
    else if (word.startsWith('(')) list = [word.replace(/^\(+/, ''), ...list.slice(1)].filter(Boolean);
    else break;
  }
  if (!list.length) return [];
  // A wrapper that runs what follows `--`.
  const dashes = list.indexOf('--');
  if (dashes > 0 && RUNTIMES.has(program(list[0])) && list[dashes + 1]) list = list.slice(dashes + 1);
  const name = program(list[0]);
  const rest = list.slice(1);
  if (SHELLS.has(name) && depth < 2) {
    const at = rest.findIndex((w) => /^(?:-\w*c|-command|\/c)$/i.test(w));
    if (at >= 0 && rest[at + 1]) return actions(rest.slice(at + 1).join(' '), depth + 1);
  }
  const takes = SEARCH.has(name) ? TAKES_VALUE.search : READ.has(name) ? TAKES_VALUE.read : null;
  const plain = rest.filter((w, i) => !/^-/.test(w) && !takes?.test(rest[i - 1] || ''));
  const target = writes && named(writes[1].replace(/^["']|["']$/g, ''));
  if (target && (READ.has(name) || name === 'echo' || name === 'printf')) return [{ verb: 'write', target }];
  if (QUIET.has(name)) return [];
  // After a pipe these only trim what the first one gave.
  if (piped && (READ.has(name) || SEARCH.has(name) || ['sed', 'awk', 'sort', 'uniq', 'cut', 'tr', 'tee', 'jq', 'select-object', 'out-string', 'where-object', 'foreach-object', 'format-table'].includes(name))) return [];
  if (READ.has(name)) return plain.length ? files('read', plain) : [];
  if (name === 'sed' || name === 'awk') {
    const inPlace = rest.some((w) => /^(?:-i|--in-place)/.test(w));
    return files(inPlace ? 'write' : 'read', plain.slice(1));
  }
  if (SEARCH.has(name)) {
    const pattern = (rest.includes('-e') ? rest[rest.indexOf('-e') + 1] : plain[0]) || '';
    return [{ verb: 'search', target: cut(pattern.replace(/\s+/g, ' ')) }];
  }
  if (LIST.has(name)) return [{ verb: 'list', target: named(plain[0] || '') }];
  if (REMOVE.has(name)) return files('remove', plain);
  if (COPY.has(name)) return files('copy', plain.slice(0, Math.max(1, plain.length - 1)));
  if (WRITE.has(name)) return files('write', plain.slice(0, 1));
  if (FETCH.has(name)) {
    const url = plain.find((w) => /^https?:/.test(w)) || '';
    return [{ verb: 'fetch', target: cut(url.replace(/^https?:\/\//, '').replace(/[?#].*$/, '')) }];
  }
  if (RUNTIMES.has(name) && !(WITH_SUBCOMMAND.has(name) && /^\w+$/.test(plain[0] || ''))) {
    if (rest.includes('--test')) return [{ verb: 'run', target: `${name} --test` }];
    const inline = rest.some((w) => /^(?:-|-c|-e|--eval)$/.test(w)) || !plain.length;
    const script = inline ? '' : named(plain.find((w) => /[./\\]/.test(w)) || plain[0]);
    return [script ? { verb: 'run', target: script } : { verb: 'script', target: name }];
  }
  if (WITH_SUBCOMMAND.has(name)) {
    const sub = plain.filter((w) => /^[\w:.-]+$/.test(w)).slice(0, name === 'npm' && plain[0] === 'run' ? 2 : 1);
    return [{ verb: 'run', target: cut([name, ...sub].join(' ')) }];
  }
  const own = named(list[0]);
  // `name() {` defines a function of the script; it does nothing yet.
  return /^[a-z_@][\w.@+-]*$/i.test(own) ? [{ verb: 'run', target: own }] : [];
}

function files(verb, paths) {
  const names = [...new Set(paths.map(named).filter(Boolean))];
  return names.length ? [{ verb, target: names[0], more: names.length - 1 }] : [{ verb, target: '' }];
}

function actions(text, depth = 0) {
  const all = String(text || '').replace(CUT_MARK, '').slice(0, MAX_TEXT);
  const own = new Set([...all.matchAll(/(?:^|[\s;])([\w-]{1,40})\s{0,4}\(\)\s{0,4}\{/g)].map((m) => m[1]));
  return statements(all).flatMap((s) => describe(s, depth)).filter((a) => !own.has(a.target));
}

/** The one or two most telling things a command does, in the order it does them. */
export function commandActions(text) {
  const merged = new Map();
  for (const a of actions(text)) {
    const old = merged.get(a.verb === 'run' ? `run:${a.target}` : a.verb);
    if (!old) merged.set(a.verb === 'run' ? `run:${a.target}` : a.verb, { more: 0, ...a });
    else if (a.verb !== 'run' && a.target && a.target !== old.target) {
      if (old.target) old.more += 1 + (a.more || 0);
      else Object.assign(old, { more: 0 }, a);
    }
  }
  const all = [...merged.values()];
  const kept = new Set([...all].sort((a, b) => WEIGHT[b.verb] - WEIGHT[a.verb]).slice(0, 2));
  return all.filter((a) => kept.has(a));
}

const known = new Map();

/** Name of a command for a card, a list or a node of the graph. */
export function commandTitle(text) {
  const key = `${getLocale()}|${text}`;
  const old = known.get(key);
  if (old) return old;
  const parts = commandActions(text).map(({ verb, target, more }) => {
    const base = target ? t(`command.${verb}`, { target }) : t(`command.${verb}Any`);
    return more ? t('command.more', { text: base, n: more }) : base;
  });
  const line = String(text || '').replace(/\s+/g, ' ').trim();
  const joined = parts.join(' · ');
  const title = joined || cut(line);
  if (known.size > 600) known.clear();
  known.set(key, title);
  return title;
}
