/**
 * Runtime Bridge (SRP: Tauri v2 IPC bootstrap + loopback API URL & Bearer auth).
 * Strictly local (127.0.0.1) and read-only desktop bridge.
 */

let bootstrapPromise = null;
let cachedRuntime = {
  isTauri: false,
  apiBaseUrl: '',
  sessionToken: '',
  readOnly: true,
  locale: 'auto',
  appVersion: '0.1.0',
};

const TOKEN_KEY = 'swe-token';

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

export function saveToken(token) {
  cachedRuntime.sessionToken = token;
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch { /* lasts until page closes */ }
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
          readOnly: true,
          locale: String(info?.locale || 'auto'),
          appVersion: String(info?.appVersion || '0.1.0'),
        };
        return cachedRuntime;
      } catch {
        // Fall back to same-origin mode
      }
    }
    cachedRuntime = {
      isTauri: false,
      apiBaseUrl: '',
      sessionToken: browserToken(),
      readOnly: true,
      // A page has no native preference: the language saved in the browser stays.
      locale: '',
      appVersion: '0.1.0',
    };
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

export async function pickNativeFolder(initialPath, title) {
  const invoked = tauriInvoke('pick_workspace_folder', {
    initialPath: initialPath || null,
    title: title || null,
  });
  if (!invoked) return undefined;
  return invoked;
}

export function setNativeWindowTitle(title) {
  if (!title) return null;
  return tauriInvoke('set_window_title', { title: String(title) });
}

export function syncNativeLocale(locale) {
  if (!locale) return null;
  return tauriInvoke('sync_locale', { locale: String(locale) });
}

export function openLocalesFolder() {
  return tauriInvoke('open_locales_folder', {});
}

export function nativeFullscreen(value) {
  return tauriInvoke('window_fullscreen', { value: value ?? null });
}

/** `state`, `minimize`, `toggle_maximize` or `close`. Resolves to whether the window is maximized. */
export function windowControl(action) {
  return tauriInvoke('window_control', { action });
}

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

export function getPipSnapshot() { return tauriInvoke('get_pip_snapshot', {}); }
export function getPipStatus() { return tauriInvoke('get_pip_status', {}); }
export function pipToggle() { return tauriInvoke('pip_toggle', {}); }
export function pipExpand() { return tauriInvoke('pip_expand', {}); }
export function pipDismiss() { return tauriInvoke('pip_dismiss', {}); }
export function pipSetHovered(hovered) { return tauriInvoke('pip_set_hovered', { hovered: Boolean(hovered) }); }
export function pipUpdatePrefs(patch) { return tauriInvoke('pip_update_prefs', { patch }); }
export function pipSyncTheme(theme) { return tauriInvoke('pip_sync_theme', { theme }); }

export async function openExternalUrl(url) {
  const invoked = tauriInvoke('open_external_url', { url });
  if (invoked) return invoked;
  if (/^https?:\/\//i.test(url)) window.open(url, '_blank', 'noopener,noreferrer');
}

/** Authenticated fetch-based SSE reader so Bearer tokens stay in headers. */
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
