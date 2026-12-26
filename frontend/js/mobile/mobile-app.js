/**
 * Entry controller for the read-only Mobile PWA view (`/?view=mobile`).
 */
import { RemoteMobileClient } from './mobile-client.js';
import { MobileChatView } from './mobile-chat.js';
import { renderRadarSkeleton, renderRadarView } from './mobile-radar.js';
import { getAvailableLocales, getLocale, initI18n, onLocaleChange, setLocale, t } from '../i18n.js';

const $ = (sel) => document.querySelector(sel);

const CONN_UI = {
  connecting: {
    label: 'Conectando…',
    svg: '<svg class="m-svg" viewBox="0 0 24 24" width="14" height="14"><path d="M21 12a9 9 0 1 1-6.219-8.56"></path></svg>',
  },
  connected: {
    label: 'Conectado',
    svg: '<svg class="m-svg" viewBox="0 0 24 24" width="14" height="14"><polyline points="20 6 9 17 4 12"></polyline></svg>',
  },
  reconnecting: {
    label: 'Reconectando…',
    svg: '<svg class="m-svg" viewBox="0 0 24 24" width="14" height="14"><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg>',
  },
  revoked: {
    label: 'Sesión revocada',
    svg: '<svg class="m-svg" viewBox="0 0 24 24" width="14" height="14"><rect x="3" y="11" width="18" height="11" rx="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>',
  },
};

function registerMobileServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
  });
}

function init() {
  registerMobileServiceWorker();

  const connBox = $('#m-conn-status');
  const connIcon = $('#m-conn-icon');
  const connLabel = $('#m-conn-label');
  const revokedView = $('#m-revoked-view');
  const revokedDesc = $('#m-revoked-desc');
  const radarView = $('#m-view-radar');
  const chatView = $('#m-view-chat');
  const radarSummary = $('#m-radar-summary');
  const radarList = $('#m-radar-list');
  const bottomNav = document.querySelector('.m-bottom-nav');

  let activeTab = 'radar';
  let radarRefreshTimer = null;
  let lastSnap = null;
  let lastConn = 'connecting';

  const setConnState = (state) => {
    lastConn = state;
    const info = CONN_UI[state] || CONN_UI.connecting;
    connBox.dataset.state = state;
    const keyMap = { connecting: 'orch.connecting', connected: 'mobile.connected', reconnecting: 'mobile.reconnecting', revoked: 'mobile.revoked' };
    connLabel.textContent = t(keyMap[state] || 'orch.connecting', null, info.label);
    const parsed = new DOMParser().parseFromString(info.svg, 'image/svg+xml');
    if (parsed.documentElement && parsed.documentElement.tagName.toLowerCase() === 'svg') {
      connIcon.replaceChildren(document.importNode(parsed.documentElement, true));
    }
  };

  const langBtn = $('#m-lang-btn');
  const syncLangBtn = () => { if (langBtn) langBtn.textContent = getLocale().toUpperCase(); };
  void initI18n().then(() => {
    syncLangBtn();
    setConnState(lastConn);
    if (lastSnap) {
      renderRadarView(radarSummary, radarList, lastSnap.radar);
      chat.setSnapshot(lastSnap.feed);
    }
  });
  langBtn?.addEventListener('click', () => {
    const codes = getAvailableLocales().map((l) => l.code);
    const list = codes.length ? codes : ['en', 'es'];
    const idx = list.indexOf(getLocale());
    const next = list[(idx + 1) % list.length];
    void setLocale(next);
  });
  onLocaleChange(() => {
    syncLangBtn();
    setConnState(lastConn);
    if (lastSnap) {
      renderRadarView(radarSummary, radarList, lastSnap.radar);
      chat.setSnapshot(lastSnap.feed);
    }
  });

  const setTab = (tab) => {
    activeTab = tab === 'chat' ? 'chat' : 'radar';
    if (!revokedView.classList.contains('hidden')) return;
    radarView.classList.toggle('hidden', activeTab !== 'radar');
    chatView.classList.toggle('hidden', activeTab !== 'chat');
    for (const btn of document.querySelectorAll('.m-nav-btn')) {
      const selected = btn.dataset.tab === activeTab;
      btn.classList.toggle('active', selected);
      btn.setAttribute('aria-selected', String(selected));
    }
    if (activeTab === 'chat') {
      chat.scrollToBottom();
    }
  };

  let client = null;
  const chat = new MobileChatView({
    providersNode: $('#m-filter-providers'),
    projectsNode: $('#m-filter-projects'),
    streamNode: $('#m-chat-stream'),
    jumpBtn: $('#m-chat-jump'),
    onExpandFull: (id) => client?.fetchFullEvent(id),
  });

  renderRadarSkeleton(radarSummary, radarList);
  chat.renderSkeleton();

  client = new RemoteMobileClient({
    onState: (state) => {
      setConnState(state);
      if (state === 'reconnecting') {
        renderRadarSkeleton(radarSummary, radarList);
      }
    },
    onSnapshot: (snap) => {
      lastSnap = snap;
      revokedView.classList.add('hidden');
      bottomNav.classList.remove('hidden');
      setTab(activeTab);
      renderRadarView(radarSummary, radarList, snap.radar);
      chat.setSnapshot(snap.feed);
    },
    onRadarDelta: () => {
      // Debounced lightweight snapshot refresh keeps active projects & phases exact without duplicating graph math.
      if (radarRefreshTimer) return;
      radarRefreshTimer = window.setTimeout(() => {
        radarRefreshTimer = null;
        void client.resyncSnapshot();
      }, 600);
    },
    onFeedDelta: (delta) => {
      chat.applyDelta(delta);
    },
    onRevoked: (reason) => {
      if (reason) revokedDesc.textContent = reason;
      radarView.classList.add('hidden');
      chatView.classList.add('hidden');
      bottomNav.classList.add('hidden');
      revokedView.classList.remove('hidden');
    },
  });

  for (const btn of document.querySelectorAll('.m-nav-btn')) {
    btn.addEventListener('click', () => setTab(btn.dataset.tab));
  }

  $('#m-theme-btn')?.addEventListener('click', () => {
    window.SWETheme?.toggle();
  });

  $('#m-logout-btn')?.addEventListener('click', () => {
    void client.logout();
  });

  $('#m-retry-btn')?.addEventListener('click', () => {
    revokedView.classList.add('hidden');
    bottomNav.classList.remove('hidden');
    renderRadarSkeleton(radarSummary, radarList);
    chat.renderSkeleton();
    client.start();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !client.revoked) {
      void client.resyncSnapshot();
    }
  });

  client.start();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init, { once: true });
} else {
  init();
}
