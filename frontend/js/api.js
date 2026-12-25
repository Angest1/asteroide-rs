/** HTTP client (SRP: transport only). Tauri desktop loopback + Bearer auth + JSON helpers. */
import { showNotice } from './ui.js';
import { promptDialog } from './confirm.js';
import { apiUrl, authHeaders, getRuntime, initRuntime, saveToken } from './runtime-bridge.js';

/** Several requests can fail together: the token is asked once, and not again until a reload. */
let askedToken = false;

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
      eyebrow: 'ACCESO', title: 'Token de acceso', label: 'Token',
      message: 'Abre la dirección que muestra la consola de AsteroIDE al iniciar, o pega aquí su token. Cambia en cada inicio.',
      value: getRuntime().sessionToken, confirmText: 'Continuar', iconName: 'shield',
    });
    const candidate = entered?.trim();
    if (candidate) {
      try {
        const check = await fetch(apiUrl('/api/state'), { headers: { authorization: `Bearer ${candidate}` } });
        if (check.ok) {
          saveToken(candidate);
          window.location.reload();
        } else {
          showNotice('Token de acceso inválido.', true);
        }
      } catch {
        showNotice('No se pudo validar el token.', true);
      }
    }
  }
  if (response.status === 401) throw new Error('Hace falta el token de acceso. Recarga la página para escribirlo.');
  if (!response.ok) throw new Error(result.error || `Request failed (${response.status}).`);
  return result;
}

export async function post(url, body = {}) {
  return api(url, { method: 'POST', body: JSON.stringify(body) });
}
