/** Export the currently selected read-only live chat conversation to Markdown. */
import { S } from './state.js';
import { api } from './api.js';
import { fullDate } from './format.js';
import { t } from './i18n.js';
import { showNotice } from './ui.js';

export async function exportConversation() {
  const sid = S.selectedSessionId;
  if (!sid) {
    showNotice(t('feed.selectToExport', null, 'Selecciona una conversación para exportarla.'), true);
    return;
  }
  try {
    const snap = await api(`/api/feed/snapshot?sessionId=${encodeURIComponent(sid)}&limit=500`);
    const events = snap?.events || [];
    if (!events.length) {
      showNotice(t('feed.noMessagesExport', null, 'No hay mensajes disponibles para exportar.'), true);
      return;
    }
    const sess = (snap.sessions || []).find((s) => s.id === sid);
    const title = sess?.title || sid;
    const parts = [`# ${title}`, ''];
    for (const ev of events) {
      if (ev.role === 'tool_event') continue;
      const who = ev.role === 'user' ? t('common.you') : ev.role === 'system' ? t('common.system') : (S.PROVIDER_NAMES[ev.provider] || ev.provider || t('common.agent'));
      const when = ev.timestamp ? ` · ${fullDate(ev.timestamp)}` : '';
      parts.push(`## ${who}${when}`, '', String(ev.content || '').trim(), '');
    }
    const blob = new Blob([`${parts.join('\n').trimEnd()}\n`], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const name = String(title).replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'conversation';
    link.href = url;
    link.download = `${name}.md`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (err) {
    showNotice(err.message, true);
  }
}
