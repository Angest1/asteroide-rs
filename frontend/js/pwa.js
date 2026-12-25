import { $ } from './dom.js';

let deferredInstallPrompt = null;

export function setupPwa(options = {}) {
  const { onNewChat, onSetDrawer, onShowNotice } = options;

  const isDesktopWebView = Boolean(window.__TAURI_INTERNALS__)
    || window.location.hostname === 'tauri.localhost'
    || window.location.protocol === 'tauri:';

  // In native Tauri desktop, assets are already bundled locally inside the binary.
  // Never register a PWA Service Worker (it can pin stale HTML/JS across releases);
  // actively unregister any legacy SW and purge CacheStorage instead.
  if (isDesktopWebView) {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.getRegistrations()
        .then((regs) => Promise.all(regs.map((r) => r.unregister())))
        .catch(() => {});
    }
    if ('caches' in window) {
      caches.keys()
        .then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
        .catch(() => {});
    }
    return;
  }

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js', { scope: '/' })
        .then((reg) => {
          reg.addEventListener('updatefound', () => {
            const installing = reg.installing;
            if (installing) {
              installing.addEventListener('statechange', () => {
                if (installing.state === 'installed' && navigator.serviceWorker.controller) {
                  // Service worker updated cleanly
                }
              });
            }
          });
        })
        .catch((error) => {
          console.debug('Service Worker no registrado:', error);
        });
    });
  }

  const isStandalone = window.matchMedia('(display-mode: standalone)').matches ||
    window.navigator.standalone === true;

  const installButtons = [$('#install-app')].filter(Boolean);

  if (isStandalone) {
    installButtons.forEach((btn) => btn.classList.add('hidden'));
    return;
  }

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredInstallPrompt = event;
    installButtons.forEach((btn) => btn.classList.remove('hidden'));
  });

  installButtons.forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!deferredInstallPrompt) {
        onShowNotice?.('Para instalar como app: pulsa el botón de instalación en la barra de navegación.');
        return;
      }
      try {
        await deferredInstallPrompt.prompt();
        const choice = await deferredInstallPrompt.userChoice;
        if (choice && choice.outcome === 'accepted') {
          installButtons.forEach((b) => b.classList.add('hidden'));
        }
      } catch (error) {
        console.debug('PWA prompt error:', error);
      } finally {
        deferredInstallPrompt = null;
      }
    });
  });

  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    installButtons.forEach((btn) => btn.classList.add('hidden'));
    onShowNotice?.('AsteroIDE se ha instalado en tu equipo.');
  });

  try {
    const params = new URLSearchParams(window.location.search);
    const action = params.get('action');
    if (action === 'new-chat') {
      setTimeout(() => onNewChat?.(), 200);
    } else if (action === 'panel') {
      setTimeout(() => onSetDrawer?.(true), 200);
    }
  } catch { /* ignore URL parsing error */ }
}
