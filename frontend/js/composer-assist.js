/** Composer helpers (SRP: slash commands, @file mentions, text attachments and follow-up suggestions). */
import { S } from './state.js';
import { exportConversation } from './export-chat.js';
import { loadTreeDirectory } from './tree-view.js';
import { showNotice } from './ui.js';
import { $, button, element, icon } from './dom.js';

/* ---------- attachments (text files only; they travel inside the prompt) ---------- */

const MAX_ATTACHMENT_CHARS = 40_000;
const MAX_PROMPT_CHARS = 100_000;

function attachments() { return S.attachments || (S.attachments = []); }

export function renderAttachments() {
  const row = $('#attachments');
  if (!row) return;
  row.replaceChildren();
  row.classList.toggle('hidden', !attachments().length);
  attachments().forEach((file, index) => {
    const chip = element('span', 'attachment-chip');
    chip.append(icon('file', 'attachment-icon'), element('span', 'attachment-name', file.name));
    chip.title = `${file.name} · ${file.text.length.toLocaleString()} caracteres`;
    const remove = button(icon('close'), 'remove-attachment', 'attachment-remove');
    remove.setAttribute('aria-label', `Quitar ${file.name}`);
    remove.addEventListener('click', () => { attachments().splice(index, 1); renderAttachments(); });
    chip.append(remove);
    row.append(chip);
  });
}

export function clearAttachments() {
  S.attachments = [];
  renderAttachments();
}

export async function addAttachments(files) {
  for (const file of files) {
    if (file.type.startsWith('image/')) { showNotice('Las imágenes todavía no se pueden enviar: los agentes de este proyecto solo reciben texto.', true); continue; }
    if (file.size > MAX_ATTACHMENT_CHARS * 4) { showNotice(`${file.name} es demasiado grande para adjuntarlo.`, true); continue; }
    const text = await file.text();
    if (text.includes('\u0000')) { showNotice(`${file.name} no es un archivo de texto.`, true); continue; }
    if (text.length > MAX_ATTACHMENT_CHARS) { showNotice(`${file.name} supera ${MAX_ATTACHMENT_CHARS.toLocaleString()} caracteres.`, true); continue; }
    attachments().push({ name: file.name, text });
  }
  renderAttachments();
}

/** The typed message plus every attachment as a fenced block; null when there is nothing to send or it is too long. */
export function composeMessage(typed) {
  const blocks = attachments().map((file) => {
    const fence = '`'.repeat(Math.max(3, (file.text.match(/`+/g) || []).reduce((max, run) => Math.max(max, run.length + 1), 3)));
    return `Archivo adjunto: ${file.name}\n${fence}\n${file.text}\n${fence}`;
  });
  const message = [typed, ...blocks].filter(Boolean).join('\n\n').trim();
  if (message.length > MAX_PROMPT_CHARS) { showNotice('El mensaje con sus adjuntos supera el límite de 100.000 caracteres.', true); return null; }
  return message || null;
}

/* ---------- slash commands and @file mentions ---------- */

const COMMANDS = [
  { name: 'pipeline', hint: 'Modo: flujo completo con varios agentes', run: () => selectMode('pipeline') },
  { name: 'chat', hint: 'Modo: preguntas de solo lectura', run: () => selectMode('chat') },
  { name: 'agente', hint: 'Modo: un agente con permiso de escritura', run: () => selectMode('agent') },
  { name: 'exportar', hint: 'Descargar la conversación en Markdown', run: () => exportConversation() },
  { name: 'detener', hint: 'Detener al agente', run: () => { if (!$('#stop').classList.contains('hidden')) $('#stop').click(); } },
];

function selectMode(mode) {
  const option = document.querySelector(`.mode-option[data-mode="${mode}"]`);
  if (!option || option.disabled) { showNotice('El modo no se puede cambiar en una conversación en curso.', true); return; }
  option.click();
}

let items = [];
let active = 0;
let request = 0;
let token = null;

const menu = () => $('#assist-menu');

function closeMenu() {
  items = []; token = null; request += 1;
  menu()?.classList.add('hidden');
}

function paintMenu() {
  const box = menu();
  if (!box) return;
  if (!items.length) { box.classList.add('hidden'); return; }
  box.replaceChildren(...items.map((item, index) => {
    const row = element('button', `assist-item${index === active ? ' active' : ''}`);
    row.type = 'button';
    row.append(element('span', 'assist-label', item.label), element('span', 'assist-hint', item.hint || ''));
    row.addEventListener('mousedown', (event) => { event.preventDefault(); accept(index); });
    return row;
  }));
  box.classList.remove('hidden');
  box.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
}

function currentToken(field) {
  const upto = field.value.slice(0, field.selectionStart);
  const slash = /^\/([\w-]*)$/.exec(upto);
  if (slash) return { kind: 'slash', query: slash[1], start: 0, end: upto.length };
  const mention = /(?:^|\s)@([^\s@]*)$/.exec(upto);
  if (mention) return { kind: 'mention', query: mention[1], start: upto.length - mention[1].length - 1, end: upto.length };
  return null;
}

/** Entries of the folder being typed (`@src/pi` lists `src`), or the project root plus every folder already seen. */
async function mentionCandidates(query) {
  const slash = query.lastIndexOf('/');
  const dir = slash >= 0 ? query.slice(0, slash) : '';
  const name = (slash >= 0 ? query.slice(slash + 1) : query).toLowerCase();
  const listed = new Map();
  const add = (entries) => { for (const entry of entries) listed.set(entry.path, entry); };
  add((await loadTreeDirectory(dir)).entries);
  if (!dir) for (const cached of S.treeDirCache.values()) add(cached.entries);
  return [...listed.values()]
    .filter((entry) => entry.name.toLowerCase().includes(name))
    .sort((a, b) => (a.name.toLowerCase().startsWith(name) === b.name.toLowerCase().startsWith(name) ? 0 : a.name.toLowerCase().startsWith(name) ? -1 : 1))
    .slice(0, 8)
    .map((entry) => ({ label: entry.type === 'dir' ? `${entry.path}/` : entry.path, hint: entry.type === 'dir' ? 'carpeta' : '', path: entry.path, type: entry.type }));
}

async function refreshMenu() {
  const field = $('#message');
  token = currentToken(field);
  if (!token) { closeMenu(); return; }
  const mine = ++request;
  let list;
  if (token.kind === 'slash') {
    list = COMMANDS.filter((command) => command.name.startsWith(token.query.toLowerCase())).map((command) => ({ label: `/${command.name}`, hint: command.hint, command }));
  } else {
    try { list = await mentionCandidates(token.query); } catch { list = []; }
  }
  if (mine !== request) return;
  items = list; active = 0;
  paintMenu();
}

function accept(index) {
  const item = items[index];
  const field = $('#message');
  const current = token;
  if (!item || !current) return;
  if (item.command) {
    field.value = ''; closeMenu();
    field.dispatchEvent(new Event('input'));
    item.command.run();
    return;
  }
  const insert = item.type === 'dir' ? `@${item.path}/` : `@${item.path} `;
  field.value = field.value.slice(0, current.start) + insert + field.value.slice(current.end);
  const caret = current.start + insert.length;
  field.setSelectionRange(caret, caret);
  field.dispatchEvent(new Event('input'));
  field.focus();
  if (item.type !== 'dir') closeMenu();
}

export function initComposerAssist() {
  const field = $('#message');
  if (!field) return;
  field.addEventListener('input', () => { void refreshMenu(); });
  field.addEventListener('click', () => { void refreshMenu(); });
  field.addEventListener('blur', () => setTimeout(closeMenu, 120));
  // Capture phase: while the menu is open its keys must not reach the send / stop handlers.
  field.addEventListener('keydown', (event) => {
    if (!items.length || menu()?.classList.contains('hidden')) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault(); event.stopImmediatePropagation();
      active = (active + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
      paintMenu();
    } else if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault(); event.stopImmediatePropagation();
      accept(active);
    } else if (event.key === 'Escape') {
      event.preventDefault(); event.stopImmediatePropagation();
      closeMenu();
    }
  }, true);

  const input = $('#attach-input');
  $('#attach-file')?.addEventListener('click', () => input?.click());
  input?.addEventListener('change', async () => { await addAttachments([...input.files]); input.value = ''; });
  const zone = $('#composer');
  zone.addEventListener('dragover', (event) => { if (event.dataTransfer?.types.includes('Files')) { event.preventDefault(); zone.classList.add('dragging'); } });
  zone.addEventListener('dragleave', () => zone.classList.remove('dragging'));
  zone.addEventListener('drop', async (event) => {
    zone.classList.remove('dragging');
    if (!event.dataTransfer?.files.length) return;
    event.preventDefault();
    await addAttachments([...event.dataTransfer.files]);
  });
  field.addEventListener('paste', async (event) => {
    const files = [...(event.clipboardData?.files || [])];
    if (!files.length) return;
    event.preventDefault();
    await addAttachments(files);
  });
}
