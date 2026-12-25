/** HTTP client (SRP: transport only). Tauri desktop loopback + Bearer auth + JSON helpers. */
import { S } from './state.js';
import { showNotice } from './ui.js';
import { promptDialog } from './confirm.js';
import { safeStorage } from './dom.js';
import { apiUrl, authHeaders, initRuntime } from './runtime-bridge.js';

export async function api(url, options = {}) {
  await initRuntime();
  const baseHeaders = {
    ...(options.body ? { 'content-type': 'application/json' } : {}),
    ...(options.headers || {}),
  };
  const headers = authHeaders(baseHeaders);
  if (S.accessToken && !headers.authorization) headers.authorization = `Bearer ${S.accessToken}`;

  const response = await fetch(apiUrl(url), { ...options, headers });
  const result = await response.json().catch(() => ({}));
  if (response.status === 401) {
    const entered = await promptDialog({
      eyebrow: 'ACCESO REMOTO', title: 'Token de acceso', label: 'Token',
      message: 'Aparece en la consola del servidor al iniciar con acceso remoto.',
      value: S.accessToken || '', confirmText: 'Continuar', iconName: 'shield',
    });
    const candidate = entered?.trim();
    if (candidate) {
      try {
        const check = await fetch(apiUrl('/api/state'), { headers: { authorization: `Bearer ${candidate}` } });
        if (check.ok) {
          S.accessToken = candidate;
          safeStorage('set', 'swe-token', candidate);
          window.location.reload();
        } else {
          showNotice('Token de acceso inválido.', true);
        }
      } catch {
        showNotice('No se pudo validar el token.', true);
      }
    }
    throw new Error(result.error || 'Token de acceso requerido.');
  }
  if (!response.ok) throw new Error(result.error || `Request failed (${response.status}).`);
  return result;
}

export async function post(url, body = {}) {
  return api(url, { method: 'POST', body: JSON.stringify(body) });
}
