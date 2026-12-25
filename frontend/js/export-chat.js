/** Export the open conversation as a Markdown file (SRP: serialising a task transcript only). */
import { S } from './state.js';
import { showNotice } from './ui.js';
import { fullDate } from './format.js';

const SPEAKER = { user: 'Tú', system: 'Sistema' };

export function conversationMarkdown(task) {
  const parts = [`# ${task.title || 'Conversación'}`, ''];
  for (const message of task.messages) {
    if (message.hidden || message.superseded) continue;
    const speaker = SPEAKER[message.role] || S.AGENT_SHORT?.[message.agent] || 'Agente';
    const when = message.timestamp ? ` · ${fullDate(message.timestamp)}` : '';
    parts.push(`## ${speaker}${when}`, '', (message.content || '').trim(), '');
  }
  return `${parts.join('\n').trimEnd()}\n`;
}

export function exportConversation() {
  const task = S.selectedTask;
  if (!task) { showNotice('Abre una conversación para exportarla.', true); return; }
  const blob = new Blob([conversationMarkdown(task)], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  const name = String(task.title || 'conversacion').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'conversacion';
  link.href = url;
  link.download = `${name}.md`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
