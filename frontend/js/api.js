/** HTTP client (SRP: transport only). Tauri desktop loopback + Bearer auth + JSON helpers. */
import { t } from './i18n.js';
import { showNotice } from './ui.js';
import { promptDialog } from './confirm.js';
import { apiUrl, authHeaders, getRuntime, initRuntime, saveToken } from './runtime-bridge.js';

/** Several requests can fail together: the token is asked once, and not again until a reload. */
let askedToken = false;

/** The server answers with a stable code when the person has to read the reason; the catalog has its words. */
function serverError(result, status) {
  if (!result.error) return t('errors.requestFailed', { status });
  return t(`errors.server.${result.error}`, null, result.error);
}

export async function api(url, options = {}) {
  await initRuntime();
  const baseHeaders = {
    ...(options.body ? { 'content-type': 'application/json' } : {}),
    ...(options.headers || {}),
  };
  const headers = authHeaders(baseHeaders);

  const response = await fetch(apiUrl(url), { ...options, headers });
  const result = await response.json().catch(() => ({}));
  if (response.status === 401 && !askedToken) {
    askedToken = true;
    const entered = await promptDialog({
      eyebrow: t('dialog.accessEyebrow'), title: t('dialog.tokenTitle'), label: t('dialog.tokenLabel'),
      message: t('dialog.tokenMessage'),
      value: getRuntime().sessionToken, confirmText: t('dialog.continue'), iconName: 'shield',
    });
    const candidate = entered?.trim();
    if (candidate) {
      try {
        const check = await fetch(apiUrl('/api/state'), { headers: { authorization: `Bearer ${candidate}` } });
        if (check.ok) {
          saveToken(candidate);
          window.location.reload();
        } else {
          showNotice(t('errors.tokenInvalid'), true);
        }
      } catch {
        showNotice(t('errors.tokenCheckFailed'), true);
      }
    }
  }
  if (response.status === 401) throw new Error(t('errors.tokenNeededReload'));
  if (!response.ok) throw new Error(serverError(result, response.status));
  return result;
}

export async function post(url, body = {}) {
  return api(url, { method: 'POST', body: JSON.stringify(body) });
}

export async function apiBlob(url) {
  await initRuntime();
  const headers = authHeaders({});
  const response = await fetch(apiUrl(url), { headers });
  if (response.status === 401) throw new Error(t('errors.tokenNeeded'));
  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw new Error(serverError(err, response.status));
  }
  const blob = await response.blob();
  return {
    blob,
    contentType: response.headers.get('content-type') || blob.type || '',
    size: blob.size,
  };
}
