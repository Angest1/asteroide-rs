/** Generic UI feedback (SRP: toasts and clipboard only). */
import { $, element, icon } from './dom.js';
import { t } from './i18n.js';

let home = null;

export function showNotice(message, isError = false) {
  const notice = $('#notice');
  // A modal window covers the page: the message has to be inside it to be seen.
  home ||= notice.parentElement;
  ([...document.querySelectorAll('dialog:modal')].pop() || home).append(notice);
  notice.textContent = message;
  notice.classList.toggle('error', isError);
  notice.classList.remove('hidden');
  clearTimeout(showNotice.timer);
  showNotice.timer = setTimeout(() => notice.classList.add('hidden'), isError ? 8000 : 4500);
}

export async function copyText(text, buttonNode) {
  try {
    await navigator.clipboard.writeText(text);
    const prevChildren = [...buttonNode.childNodes].map((n) => n.cloneNode(true));
    buttonNode.classList.add('copied');
    if (buttonNode.classList.contains('msg-action')) {
      buttonNode.replaceChildren(icon('check'));
    } else {
      buttonNode.replaceChildren(icon('check'), element('span', '', ` ${t('common.copied')}`));
    }
    setTimeout(() => {
      buttonNode.replaceChildren(...prevChildren);
      buttonNode.classList.remove('copied');
    }, 1400);
  } catch { showNotice(t('errors.copyFailed'), true); }
}

/** Opening a conversation makes its project the active one, so the tree, the Git panel and the title match. */
