/**
 * Read-only HTTP & WebSocket client for AsteroIDE Remote Access Mobile PWA.
 * Uses same-origin HttpOnly cookies (`credentials: 'same-origin'`), exponential backoff reconnect,
 * and automatic snapshot reload on reconnect or lag resync.
 */

const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 15000;

export class RemoteMobileClient {
  constructor({ onState, onSnapshot, onRadarDelta, onFeedDelta, onRevoked }) {
    this.onState = onState;
    this.onSnapshot = onSnapshot;
    this.onRadarDelta = onRadarDelta;
    this.onFeedDelta = onFeedDelta;
    this.onRevoked = onRevoked;
    this.ws = null;
    this.attempt = 0;
    this.reconnectTimer = null;
    this.stopped = false;
    this.revoked = false;
    this.resyncInFlight = false;
  }

  start() {
    this.stopped = false;
    this.revoked = false;
    this.attempt = 0;
    void this.connectCycle();
  }

  stop() {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try { this.ws.close(1000, 'client_stop'); } catch { /* ignore */ }
      this.ws = null;
    }
  }

  async fetchSnapshot() {
    const res = await fetch('/remote/api/snapshot', {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    if (res.status === 401 || res.status === 403) {
      this.handleRevoked();
      return null;
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return res.json();
  }

  async fetchFullEvent(eventId) {
    const res = await fetch(`/remote/api/feed/event?id=${encodeURIComponent(eventId)}`, {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    if (res.status === 401 || res.status === 403) {
      this.handleRevoked();
      return null;
    }
    if (!res.ok) return null;
    const data = await res.json();
    return typeof data?.content === 'string' ? data.content : null;
  }

  async logout() {
    this.stop();
    try {
      await fetch('/remote/logout', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
      });
    } catch { /* ignore network errors during logout */ }
    this.handleRevoked('Sesión cerrada correctamente.');
  }

  handleRevoked(reason) {
    if (this.revoked) return;
    this.revoked = true;
    this.stop();
    this.onState?.('revoked');
    this.onRevoked?.(reason);
  }

  async connectCycle() {
    if (this.stopped || this.revoked) return;
    this.onState?.(this.attempt === 0 ? 'connecting' : 'reconnecting');

    try {
      const snap = await this.fetchSnapshot();
      if (!snap || this.stopped || this.revoked) return;
      this.onSnapshot?.(snap);
    } catch {
      this.scheduleReconnect();
      return;
    }

    this.openWebSocket();
  }

  openWebSocket() {
    if (this.stopped || this.revoked) return;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/remote/ws`;

    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.attempt = 0;
      this.onState?.('connected');
    });

    ws.addEventListener('message', (event) => {
      if (this.ws !== ws) return;
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'session.revoked') {
        this.handleRevoked('Esta sesión fue revocada desde AsteroIDE escritorio.');
        return;
      }
      if (msg.type === 'resync') {
        void this.resyncSnapshot();
        return;
      }
      if (msg.type === 'radar.delta') {
        this.onRadarDelta?.(msg);
        return;
      }
      if (msg.type === 'feed.delta') {
        this.onFeedDelta?.(msg);
      }
    });

    ws.addEventListener('close', (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (ev.code === 4001) {
        this.handleRevoked('Esta sesión fue revocada desde AsteroIDE escritorio.');
        return;
      }
      if (!this.stopped && !this.revoked) {
        this.scheduleReconnect();
      }
    });

    ws.addEventListener('error', () => {
      // Browser fires close right after error; close handler schedules backoff.
    });
  }

  async resyncSnapshot() {
    if (this.resyncInFlight || this.stopped || this.revoked) return;
    this.resyncInFlight = true;
    try {
      const snap = await this.fetchSnapshot();
      if (snap && !this.stopped && !this.revoked) {
        this.onSnapshot?.(snap);
      }
    } catch { /* keep WS running; next drop will reconnect */ }
    finally {
      this.resyncInFlight = false;
    }
  }

  scheduleReconnect() {
    if (this.stopped || this.revoked) return;
    this.onState?.('reconnecting');
    const exp = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * Math.pow(2, this.attempt));
    const jitter = Math.floor(Math.random() * 400);
    this.attempt += 1;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectCycle();
    }, exp + jitter);
  }
}
