import { $, element, icon } from './dom.js';
import { t } from './i18n.js';

/**
 * Enterprise confirmation modal controller.
 * Replaces native window.confirm() with an accessible, theme-integrated, animated modal.
 *
 * @param {Object} options
 * @param {string} [options.title] - Modal heading
 * @param {string} [options.message] - Main explanatory message
 * @param {string} [options.detail] - Extra detail, caveat, or hint
 * @param {string} [options.eyebrow] - Category eyebrow (e.g. 'SECURITY')
 * @param {string} [options.confirmText] - Confirm button label
 * @param {string} [options.cancelText] - Cancel button label
 * @param {'warning'|'danger'|'info'|'accent'} [options.variant] - Visual theme variant
 * @param {string} [options.iconName] - SVG icon name from dom.js
 * @returns {Promise<boolean>} Resolves to true if confirmed, false if cancelled
 */
export function confirmDialog(options = {}) {
  const {
    title = t('dialog.confirmTitle'),
    message = t('dialog.confirmMessage'),
    detail = '',
    eyebrow = t('dialog.confirmEyebrow'),
    confirmText = t('common.confirm'),
    cancelText = t('common.cancel'),
    variant = 'warning',
    iconName = 'alert',
  } = options;

  return new Promise((resolve) => {
    let dialog = $('#confirm-dialog');

    if (!dialog) {
      dialog = createConfirmDialogElement();
      document.body.append(dialog);
    }

    if (typeof dialog.showModal !== 'function') {
      // Fallback for environments lacking HTMLDialogElement
      const text = `${title}\n\n${message}${detail ? `\n\n${detail}` : ''}`;
      resolve(window.confirm(text));
      return;
    }

    const eyebrowEl = dialog.querySelector('#confirm-eyebrow') || dialog.querySelector('.eyebrow');
    const titleEl = dialog.querySelector('#confirm-title') || dialog.querySelector('h2');
    const messageEl = dialog.querySelector('#confirm-message') || dialog.querySelector('.confirm-modal-message');
    const detailEl = dialog.querySelector('#confirm-detail');
    const acceptBtn = dialog.querySelector('#accept-confirm');
    const acceptText = dialog.querySelector('#confirm-accept-text') || acceptBtn;
    const cancelBtn = dialog.querySelector('#cancel-confirm');
    const closeBtn = dialog.querySelector('#close-confirm');
    const iconBadge = dialog.querySelector('#confirm-icon-badge');

    if (eyebrowEl) eyebrowEl.textContent = eyebrow;
    if (titleEl) titleEl.textContent = title;
    if (messageEl) messageEl.textContent = message;

    if (detailEl) {
      if (detail && detail.trim()) {
        detailEl.textContent = detail.trim();
        detailEl.classList.remove('hidden');
      } else {
        detailEl.textContent = '';
        detailEl.classList.add('hidden');
      }
    }

    if (acceptText) {
      if (acceptText === acceptBtn) {
        acceptBtn.textContent = confirmText;
      } else {
        acceptText.textContent = confirmText;
      }
    }

    if (cancelBtn) cancelBtn.textContent = cancelText;

    if (iconBadge) {
      iconBadge.className = `confirm-icon-badge ${variant}`;
      iconBadge.replaceChildren(icon(iconName || (variant === 'danger' ? 'alert' : variant === 'warning' ? 'alert' : 'info')));
    }

    if (acceptBtn) {
      acceptBtn.className = `primary-button confirm-accept-btn btn-${variant}`;
    }

    let settled = false;
    const cleanup = (result) => {
      if (settled) return;
      settled = true;
      dialog.removeEventListener('click', onBackdropClick);
      dialog.removeEventListener('cancel', onCancelEvent);
      acceptBtn?.removeEventListener('click', onAccept);
      cancelBtn?.removeEventListener('click', onCancel);
      closeBtn?.removeEventListener('click', onCancel);
      if (dialog.open) {
        dialog.close();
      }
      resolve(result);
    };

    const onAccept = (event) => {
      event.preventDefault();
      cleanup(true);
    };

    const onCancel = (event) => {
      event.preventDefault();
      cleanup(false);
    };

    const onCancelEvent = (event) => {
      event.preventDefault();
      cleanup(false);
    };

    const onBackdropClick = (event) => {
      if (event.target === dialog) {
        cleanup(false);
      }
    };

    acceptBtn?.addEventListener('click', onAccept);
    cancelBtn?.addEventListener('click', onCancel);
    closeBtn?.addEventListener('click', onCancel);
    dialog.addEventListener('cancel', onCancelEvent);
    dialog.addEventListener('click', onBackdropClick);

    try {
      dialog.showModal();
      if (variant === 'danger') {
        cancelBtn?.focus();
      } else {
        acceptBtn?.focus();
      }
    } catch {
      cleanup(false);
    }
  });
}

/**
 * Theme-integrated text entry modal controller. Replaces native window.prompt().
 *
 * @param {Object} options
 * @param {string} [options.title]
 * @param {string} [options.message]
 * @param {string} [options.label]
 * @param {string} [options.value] - Initial input value
 * @param {string} [options.placeholder]
 * @param {string} [options.confirmText]
 * @param {string} [options.cancelText]
 * @param {string} [options.eyebrow]
 * @param {string} [options.iconName]
 * @param {'warning'|'danger'|'info'|'accent'} [options.variant]
 * @param {boolean} [options.selectBasename] - Preselect the name without its extension
 * @param {(value: string) => string|null} [options.validate] - Returns an error message, or null when valid
 * @returns {Promise<string|null>} The entered value, or null when cancelled
 */
export function promptDialog(options = {}) {
  const {
    title = t('dialog.promptTitle'),
    message = '',
    label = '',
    value = '',
    placeholder = '',
    confirmText = t('common.accept'),
    cancelText = t('common.cancel'),
    eyebrow = t('dialog.promptEyebrow'),
    iconName = 'edit',
    variant = 'accent',
    selectBasename = false,
    validate = () => null,
  } = options;

  return new Promise((resolve) => {
    let dialog = $('#prompt-dialog');
    if (!dialog) { dialog = createPromptDialogElement(); document.body.append(dialog); }

    if (typeof dialog.showModal !== 'function') {
      const entered = window.prompt(`${title}${message ? `\n\n${message}` : ''}`, value);
      resolve(entered === null ? null : entered);
      return;
    }

    const eyebrowEl = dialog.querySelector('#prompt-eyebrow');
    const titleEl = dialog.querySelector('#prompt-title');
    const messageEl = dialog.querySelector('#prompt-message');
    const labelEl = dialog.querySelector('#prompt-label');
    const input = dialog.querySelector('#prompt-input');
    const errorEl = dialog.querySelector('#prompt-error');
    const acceptBtn = dialog.querySelector('#accept-prompt');
    const cancelBtn = dialog.querySelector('#cancel-prompt');
    const closeBtn = dialog.querySelector('#close-prompt');
    const iconBadge = dialog.querySelector('#prompt-icon-badge');

    if (eyebrowEl) eyebrowEl.textContent = eyebrow;
    if (titleEl) titleEl.textContent = title;
    if (messageEl) { messageEl.textContent = message; messageEl.classList.toggle('hidden', !message); }
    if (labelEl) { labelEl.textContent = label; labelEl.classList.toggle('hidden', !label); }
    input.value = value;
    input.placeholder = placeholder || '';
    errorEl.textContent = '';
    errorEl.classList.add('hidden');
    acceptBtn.textContent = confirmText;
    cancelBtn.textContent = cancelText;
    if (iconBadge) {
      iconBadge.className = `confirm-icon-badge ${variant}`;
      iconBadge.replaceChildren(icon(iconName));
    }

    let settled = false;
    const cleanup = (result) => {
      if (settled) return;
      settled = true;
      dialog.removeEventListener('click', onBackdropClick);
      dialog.removeEventListener('cancel', onCancelEvent);
      acceptBtn.removeEventListener('click', onAccept);
      cancelBtn.removeEventListener('click', onCancel);
      closeBtn.removeEventListener('click', onCancel);
      input.removeEventListener('keydown', onKeydown);
      if (dialog.open) dialog.close();
      resolve(result);
    };

    const submit = () => {
      const raw = input.value;
      const error = validate(raw);
      if (error) { errorEl.textContent = error; errorEl.classList.remove('hidden'); input.focus(); return; }
      cleanup(raw);
    };

    const onAccept = (event) => { event.preventDefault(); submit(); };
    const onCancel = (event) => { event.preventDefault(); cleanup(null); };
    const onCancelEvent = (event) => { event.preventDefault(); cleanup(null); };
    const onBackdropClick = (event) => { if (event.target === dialog) cleanup(null); };
    const onKeydown = (event) => { if (event.key === 'Enter') { event.preventDefault(); submit(); } };

    acceptBtn.addEventListener('click', onAccept);
    cancelBtn.addEventListener('click', onCancel);
    closeBtn.addEventListener('click', onCancel);
    input.addEventListener('keydown', onKeydown);
    dialog.addEventListener('cancel', onCancelEvent);
    dialog.addEventListener('click', onBackdropClick);

    try {
      dialog.showModal();
      input.focus();
      if (selectBasename && value) {
        const dot = value.lastIndexOf('.');
        if (dot > 0) input.setSelectionRange(0, dot);
        else input.select();
      } else {
        input.select();
      }
    } catch {
      cleanup(null);
    }
  });
}

function createPromptDialogElement() {
  const dialog = element('dialog', 'confirm-dialog prompt-dialog');
  dialog.id = 'prompt-dialog';

  const heading = element('div', 'dialog-heading');
  const headerWithIcon = element('div', 'confirm-header-with-icon');
  const badge = element('div', 'confirm-icon-badge accent');
  badge.id = 'prompt-icon-badge';
  badge.append(icon('edit'));

  const titles = element('div');
  const eyebrow = element('p', 'eyebrow', t('dialog.promptEyebrow'));
  eyebrow.id = 'prompt-eyebrow';
  const title = element('h2', '', t('dialog.promptTitle'));
  title.id = 'prompt-title';
  titles.append(eyebrow, title);
  headerWithIcon.append(badge, titles);

  const close = element('button', 'icon-button');
  close.id = 'close-prompt';
  close.type = 'button';
  close.setAttribute('aria-label', t('common.close'));
  close.append(icon('close'));
  heading.append(headerWithIcon, close);

  const message = element('p', 'dialog-description confirm-modal-message');
  message.id = 'prompt-message';

  const field = element('div', 'prompt-field');
  const label = element('label', '', '');
  label.id = 'prompt-label';
  label.setAttribute('for', 'prompt-input');
  const input = element('input', 'prompt-input');
  input.id = 'prompt-input';
  input.type = 'text';
  input.autocomplete = 'off';
  field.append(label, input);

  const error = element('p', 'field-error hidden');
  error.id = 'prompt-error';
  error.setAttribute('role', 'alert');

  const actions = element('div', 'dialog-actions');
  const cancel = element('button', 'secondary-button', t('common.cancel'));
  cancel.id = 'cancel-prompt';
  cancel.type = 'button';
  const accept = element('button', 'primary-button', t('common.accept'));
  accept.id = 'accept-prompt';
  accept.type = 'button';
  actions.append(cancel, accept);

  dialog.append(heading, message, field, error, actions);
  return dialog;
}

function createConfirmDialogElement() {
  const dialog = element('dialog', 'confirm-dialog');
  dialog.id = 'confirm-dialog';

  const heading = element('div', 'dialog-heading');
  const headerWithIcon = element('div', 'confirm-header-with-icon');
  const badge = element('div', 'confirm-icon-badge warning');
  badge.id = 'confirm-icon-badge';
  badge.append(icon('alert'));

  const titles = element('div');
  titles.append(
    element('p', 'eyebrow', t('dialog.confirmEyebrow')),
    element('h2', '', t('dialog.confirmTitle')),
  );
  titles.querySelector('p').id = 'confirm-eyebrow';
  titles.querySelector('h2').id = 'confirm-title';

  headerWithIcon.append(badge, titles);

  const close = element('button', 'icon-button');
  close.id = 'close-confirm';
  close.type = 'button';
  close.setAttribute('aria-label', t('common.close'));
  close.append(icon('close'));

  heading.append(headerWithIcon, close);

  const message = element('p', 'dialog-description confirm-modal-message');
  message.id = 'confirm-message';

  const detail = element('div', 'confirm-detail-box hidden');
  detail.id = 'confirm-detail';

  const actions = element('div', 'dialog-actions');
  const cancel = element('button', 'secondary-button', t('common.cancel'));
  cancel.id = 'cancel-confirm';
  cancel.type = 'button';

  const accept = element('button', 'primary-button btn-warning');
  accept.id = 'accept-confirm';
  accept.type = 'button';
  const span = element('span', '', t('common.confirm'));
  span.id = 'confirm-accept-text';
  accept.append(span);

  actions.append(cancel, accept);
  dialog.append(heading, message, detail, actions);

  return dialog;
}
