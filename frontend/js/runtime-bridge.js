/**
 * Runtime Bridge (SRP: Tauri v2 IPC bootstrap + loopback API URL & Bearer auth).
 * Works seamlessly both inside the hardened Tauri v2 desktop window (ephemeral loopback + 256-bit token)
 * and in headless browser mode (`asteroide-cli ui` / `asteroide-cli radar`).
 */

let bootstrapPromise = null;
let cachedRuntime = {
  isTauri: false,
  apiBaseUrl: '',
  sessionToken: '',
  launchMode: null,
  locale: 'auto',
  appVersion: '0.1.0',
};

const TOKEN_KEY = 'swe-token';

/**
 * Token of browser mode (`D-019`). The console prints it after `#`, which never reaches a server;
 * it leaves the address bar at once so it stays out of the history.
 */
function browserToken() {
  const found = /^#token=([\w-]+)$/.exec(window.location.hash)?.[1];
  if (found) {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    saveToken(found);
  }
  try {
    return found || localStorage.getItem(TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

/** Remembers the token in this browser; an empty one forgets it. */
export function saveToken(token) {
  cachedRuntime.sessionToken = token;
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch { /* It lasts until the page closes. */ }
}

function tauriInvoke(cmd, args = {}) {
  const internals = window.__TAURI_INTERNALS__;
  if (internals && typeof internals.invoke === 'function') {
    return internals.invoke(cmd, args);
  }
  return null;
}

export async function initRuntime() {
  if (bootstrapPromise) return bootstrapPromise;
  bootstrapPromise = (async () => {
    const internals = window.__TAURI_INTERNALS__;
    if (internals && typeof internals.invoke === 'function') {
      try {
        const info = await internals.invoke('get_runtime_bootstrap', {});
        cachedRuntime = {
          isTauri: true,
          apiBaseUrl: String(info?.apiBaseUrl || '').replace(/\/$/, ''),
          sessionToken: String(info?.sessionToken || ''),
          launchMode: info?.launchMode === 'radar' ? 'radar' : 'orchestrator',
          locale: String(info?.locale || 'auto'),
          appVersion: String(info?.appVersion || '0.1.0'),
        };
        return cachedRuntime;
      } catch {
        // Fall back to same-origin mode
      }
    }
    let storedMode = null;
    try {
      storedMode = localStorage.getItem('asteroide-last-mode');
    } catch { /* ignore */ }
    const pathMode = /^\/(radar|observer)\b/i.test(window.location.pathname) ? 'radar' : null;
    cachedRuntime = {
      isTauri: false,
      apiBaseUrl: '',
      sessionToken: browserToken(),
      launchMode: pathMode || (storedMode === 'radar' ? 'radar' : null),
      appVersion: '0.1.0',
    };
    // A new address pasted in an open tab only changes the part after `#`.
    window.addEventListener('hashchange', () => {
      if (window.location.hash.startsWith('#token=')) window.location.reload();
    });
    return cachedRuntime;
  })();
  return bootstrapPromise;
}

export function getRuntime() {
  return cachedRuntime;
}

export function apiUrl(path) {
  if (/^https?:\/\//i.test(path)) return path;
  const base = cachedRuntime.apiBaseUrl || '';
  return `${base}${path}`;
}

export function authHeaders(extra = {}) {
  const headers = { ...extra };
  if (cachedRuntime.sessionToken && !headers.authorization) {
    headers.authorization = `Bearer ${cachedRuntime.sessionToken}`;
  }
  return headers;
}

export async function persistLastMode(mode) {
  const normalized = mode === 'radar' ? 'radar' : 'orchestrator';
  try {
    localStorage.setItem('asteroide-last-mode', normalized);
  } catch { /* ignore */ }
  const invoked = tauriInvoke('set_last_mode', { mode: normalized });
  if (invoked) {
    try { await invoked; } catch { /* ignore */ }
  }
}

export async function pickNativeFolder(initialPath, title) {
  const invoked = tauriInvoke('pick_workspace_folder', {
    initialPath: initialPath || null,
    title: title || null,
  });
  if (!invoked) return undefined;
  return invoked;
}

/** Update the native Tauri window title dynamically when locale changes. */
export function setNativeWindowTitle(title) {
  if (!title) return null;
  return tauriInvoke('set_window_title', { title: String(title) });
}

/** Persist locale preference (`auto` | BCP-47 code) and broadcast `app://locale` to all windows. */
export function syncNativeLocale(locale) {
  if (!locale) return null;
  return tauriInvoke('sync_locale', { locale: String(locale) });
}

/** Create and open `<appDataDir>/locales` in the OS file manager (desktop only). */
export function openLocalesFolder() {
  return tauriInvoke('open_locales_folder', {});
}

/** Full screen of the desktop window (`null` value only reads it); `null` result in a browser. */
export function nativeFullscreen(value) {
  return tauriInvoke('window_fullscreen', { value: value ?? null });
}

/** Subscribe to a Tauri v2 event using internal IPC without exposing global `__TAURI__`. */
export async function listenTauriEvent(eventName, handler) {
  const internals = window.__TAURI_INTERNALS__;
  if (!internals || typeof internals.invoke !== 'function' || typeof internals.transformCallback !== 'function') {
    return () => {};
  }
  const callbackId = internals.transformCallback((ev) => {
    try { handler(ev?.payload, ev); } catch { /* isolate listener errors */ }
  });
  try {
    const eventId = await internals.invoke('plugin:event|listen', {
      event: eventName,
      target: { kind: 'Any' },
      handler: callbackId,
    });
    return async () => {
      try {
        await internals.invoke('plugin:event|unlisten', { event: eventName, eventId });
      } catch { /* window closing */ }
    };
  } catch {
    return () => {};
  }
}

export function getPipSnapshot() {
  return tauriInvoke('get_pip_snapshot', {});
}

export function getPipStatus() {
  return tauriInvoke('get_pip_status', {});
}

export function pipToggle() {
  return tauriInvoke('pip_toggle', {});
}

export function pipExpand() {
  return tauriInvoke('pip_expand', {});
}

export function pipDismiss() {
  return tauriInvoke('pip_dismiss', {});
}

export function pipSetHovered(hovered) {
  return tauriInvoke('pip_set_hovered', { hovered: Boolean(hovered) });
}

export function pipUpdatePrefs(patch) {
  return tauriInvoke('pip_update_prefs', { patch });
}

export function pipSyncTheme(theme) {
  return tauriInvoke('pip_sync_theme', { theme });
}

export function remoteGetStatus() {
  return tauriInvoke('remote_get_status', {});
}

export function remoteSetEnabled(enabled, port = null) {
  return tauriInvoke('remote_set_enabled', { enabled: Boolean(enabled), port });
}

export function remoteUpdateConfig(patch) {
  return tauriInvoke('remote_update_config', { patch });
}

export function remoteDetectTailscale() {
  return tauriInvoke('remote_detect_tailscale', {});
}

export function remoteGeneratePairingQr(allowLoopbackFallback = false) {
  return tauriInvoke('remote_generate_pairing_qr', {
    allowLoopbackFallback: Boolean(allowLoopbackFallback),
  });
}

export function remoteRevokeSession(sessionId) {
  return tauriInvoke('remote_revoke_session', { sessionId });
}

export function remoteRevokeAllSessions() {
  return tauriInvoke('remote_revoke_all_sessions', {});
}

export async function openExternalUrl(url) {
  const invoked = tauriInvoke('open_external_url', { url });
  if (invoked) return invoked;
  if (/^https?:\/\//i.test(url)) window.open(url, '_blank', 'noopener,noreferrer');
}

/**
 * Authenticated fetch-based SSE reader so Bearer tokens stay in headers (never in URL query strings).
 */
export function openAuthenticatedSse(path, { onEvent, onOpen, onError }) {
  const controller = new AbortController();
  let stopped = false;

  const connect = async () => {
    await initRuntime();
    while (!stopped) {
      try {
        const res = await fetch(apiUrl(path), {
          headers: authHeaders({ accept: 'text/event-stream' }),
          signal: controller.signal,
        });
        if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`);
        onOpen?.();

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let currentEvent = 'message';
        let dataLines = [];

        while (!stopped) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx = buffer.indexOf('\n');
          while (idx >= 0) {
            const line = buffer.slice(0, idx).replace(/\r$/, '');
            buffer = buffer.slice(idx + 1);
            if (line === '') {
              if (dataLines.length) {
                onEvent?.(currentEvent, dataLines.join('\n'));
                dataLines = [];
              }
              currentEvent = 'message';
            } else if (line.startsWith('event:')) {
              currentEvent = line.slice(6).trim() || 'message';
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trimStart());
            }
            idx = buffer.indexOf('\n');
          }
        }
      } catch (err) {
        if (!stopped) onError?.(err);
      }
      if (!stopped) {
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  };

  void connect();
  return () => {
    stopped = true;
    controller.abort();
  };
}
