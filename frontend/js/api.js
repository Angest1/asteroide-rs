/** HTTP client (SRP: transport only). Same-origin bearer handling and JSON helpers. */
import { S } from './state.js';
import { showNotice } from './ui.js';
import { promptDialog } from './confirm.js';
import { safeStorage } from './dom.js';

export async function api(url, options = {}) {
  const headers = { ...(options.body ? { 'content-type': 'application/json' } : {}), ...(options.headers || {}) };
  if (S.accessToken && !headers.authorization) headers.authorization = `Bearer ${S.accessToken}`;
  const response = await fetch(url, { ...options, headers });
  const result = await response.json().catch(() => ({}));
  if (response.status === 401) {
    // A tunneled session without a valid token: ask once, validate against a safe GET, then remember it and reload.
    const entered = await promptDialog({
      eyebrow: 'ACCESO REMOTO', title: 'Token de acceso', label: 'Token',
      message: 'Aparece en la consola del servidor al iniciar con acceso remoto.',
      value: S.accessToken || '', confirmText: 'Continuar', iconName: 'shield',
    });
    const candidate = entered?.trim();
    if (candidate) {
      try {
        const check = await fetch('/api/state', { headers: { authorization: `Bearer ${candidate}` } });
        if (check.ok) { S.accessToken = candidate; safeStorage('set', 'swe-token', candidate); window.location.reload(); }
        else showNotice('Token de acceso inválido. Revisa la consola del servidor.', true);
      } catch { showNotice('No se pudo validar el token.', true); }
    }
    throw new Error(result.error || 'Token de acceso requerido.');
  }
  if (!response.ok) throw new Error(result.error || `Request failed (${response.status}).`);
  return result;
}

export async function post(url, body = {}) {
  return api(url, { method: 'POST', body: JSON.stringify(body) });
}
