/**
 * Desktop Remote Access settings modal & Radar header trigger (`D-027`..`D-031`).
 * Available only inside the Tauri v2 desktop runtime; strictly read-only pairing and session control.
 */
import { $, element } from './dom.js';
import { getActiveLocale, onLocaleChange, t } from './i18n.js';
import {
  initRuntime,
  remoteDetectTailscale,
  remoteGeneratePairingQr,
  remoteGetStatus,
  remoteRevokeAllSessions,
  remoteRevokeSession,
  remoteSetEnabled,
  remoteUpdateConfig,
} from './runtime-bridge.js';
import { showNotice } from './ui.js';

const remoteState = {
  available: false,
  enabled: false,
  port: 43110,
  customBaseUrl: '',
  detectedTailscaleUrl: '',
  suggestedCommand: 'tailscale serve --bg http://127.0.0.1:43110',
  sessions: [],
  tailscale: null,
  tailscaleLoading: false,
  qr: null,
  countdownTimer: null,
  pollTimer: null,
};

let onChangeCallback = null;

// Painted before the catalogs load, the header button would keep the key as its name.
onLocaleChange(() => paintHeaderTriggers());

function paintHeaderTriggers() {
  const stateText = remoteState.enabled
    ? t('header.remoteActive', { port: remoteState.port, count: remoteState.sessions.length })
    : t('header.remoteInactive');
  for (const btn of document.querySelectorAll('[data-remote-open]')) {
    btn.classList.toggle('hidden', !remoteState.available);
    btn.classList.toggle('active', remoteState.enabled);
    btn.setAttribute('aria-pressed', String(remoteState.enabled));
    btn.title = stateText;
    btn.setAttribute('aria-label', stateText);
  }
}

function formatClock(ms) {
  if (!ms) return '—';
  try { return new Intl.DateTimeFormat(getActiveLocale(), { hour: '2-digit', minute: '2-digit' }).format(new Date(ms)); }
  catch { return '—'; }
}

function setFieldError(id, msg) {
  const node = $(id);
  if (!node) return;
  node.textContent = msg || '';
  node.classList.toggle('hidden', !msg);
}

function applyStatus(status) {
  if (!status) return;
  remoteState.enabled = Boolean(status.enabled);
  if (typeof status.port === 'number') remoteState.port = status.port;
  remoteState.customBaseUrl = status.customBaseUrl || '';
  remoteState.detectedTailscaleUrl = status.detectedTailscaleUrl || '';
  if (status.suggestedCommand) remoteState.suggestedCommand = status.suggestedCommand;
  remoteState.sessions = Array.isArray(status.sessions) ? status.sessions : [];
  if (!remoteState.enabled) clearQrDisplay();
  paintHeaderTriggers();
  renderModal();
  onChangeCallback?.();
}

function clearQrDisplay() {
  remoteState.qr = null;
  if (remoteState.countdownTimer) {
    clearInterval(remoteState.countdownTimer);
    remoteState.countdownTimer = null;
  }
  $('#remote-qr-stage')?.classList.add('hidden');
}

function renderSvgSafely(container, svgMarkup) {
  const parsed = new DOMParser().parseFromString(String(svgMarkup || ''), 'image/svg+xml');
  const root = parsed.documentElement;
  if (root?.tagName.toLowerCase() === 'svg') {
    root.setAttribute('width', '212');
    root.setAttribute('height', '212');
    root.setAttribute('role', 'img');
    root.setAttribute('aria-label', t('remote.qrAria'));
    container.replaceChildren(document.importNode(root, true));
  }
}

function updateQrCountdown() {
  const countNode = $('#remote-qr-countdown');
  if (!remoteState.qr || !countNode) return;
  const remaining = Math.max(0, Math.ceil((remoteState.qr.expiresAtMs - Date.now()) / 1000));
  countNode.dataset.expired = String(remaining <= 0);
  if (remaining <= 0) {
    countNode.textContent = t('remote.qrExpired');
    if (remoteState.countdownTimer) { clearInterval(remoteState.countdownTimer); remoteState.countdownTimer = null; }
    return;
  }
  countNode.textContent = t('remote.qrExpiresIn', { seconds: remaining });
}

function renderTailscaleBlock() {
  const badge = $('#remote-ts-badge');
  const detail = $('#remote-ts-detail');
  const cmdCode = $('#remote-ts-cmd');
  if (cmdCode) cmdCode.textContent = remoteState.suggestedCommand;
  const setBadge = (text, tone) => { if (badge) { badge.textContent = text; badge.dataset.tone = tone; } };

  if (remoteState.tailscaleLoading) {
    setBadge(t('remote.detecting'), 'pending');
    if (detail) detail.textContent = t('remote.detectingDetail');
    return;
  }
  const ts = remoteState.tailscale;
  if (!ts) {
    setBadge('Sin verificar', 'muted');
    if (detail) detail.textContent = 'Pulsa «Detectar» para comprobar si Tailscale Serve apunta a este puerto.';
    return;
  }
  if (ts.serveActiveForPort && ts.detectedHttpsUrl) setBadge('Tailscale Serve activo', 'ok');
  else if (ts.running) setBadge('Tailscale conectado', 'warn');
  else if (ts.installed) setBadge('Tailscale detenido', 'muted');
  else setBadge('No instalado', 'muted');
  if (detail) detail.textContent = ts.detail || '';
}

function renderSessionsList() {
  const list = $('#remote-sessions-list');
  const revokeAllBtn = $('#remote-revoke-all');
  const countEl = $('#remote-sessions-count');
  if (!list) return;

  const sessions = remoteState.sessions;
  if (countEl) countEl.textContent = String(sessions.length);
  if (revokeAllBtn) revokeAllBtn.disabled = sessions.length === 0;

  if (!sessions.length) {
    list.replaceChildren(
      element('p', 'remote-empty', 'Ningún dispositivo emparejado en esta sesión.'),
    );
    return;
  }

  const frag = document.createDocumentFragment();
  for (const s of sessions) {
    const row = element('div', 'remote-session-row');
    const meta = element('div', 'remote-session-meta');
    meta.append(
      element('strong', 'remote-session-ua', s.userAgentSummary || 'Dispositivo'),
      element(
        'span',
        'remote-session-time',
        `${s.id} · Creada ${formatClock(s.createdAtMs)} · Última act. ${formatClock(s.lastActivityMs)}`,
      ),
    );
    const revokeBtn = element('button', 'remote-btn-subtle', 'Revocar');
    revokeBtn.type = 'button';
    revokeBtn.addEventListener('click', async () => {
      revokeBtn.disabled = true;
      try {
        const next = await remoteRevokeSession(s.id);
        applyStatus(next);
        showNotice('Sesión remota revocada.');
      } catch (err) {
        showNotice(String(err), true);
        revokeBtn.disabled = false;
      }
    });
    row.append(meta, revokeBtn);
    frag.append(row);
  }
  list.replaceChildren(frag);
}

function renderModal() {
  const toggle = $('#remote-enabled-toggle');
  const statusPill = $('#remote-server-pill');
  const portInput = $('#remote-port-input');
  const urlInput = $('#remote-url-input');
  const qrBtn = $('#remote-generate-qr');
  const localCheck = $('#remote-allow-loopback');

  if (toggle) toggle.checked = remoteState.enabled;
  if (statusPill) {
    statusPill.textContent = remoteState.enabled
      ? `Escuchando en 127.0.0.1:${remoteState.port}`
      : 'Desactivado';
    statusPill.dataset.active = String(remoteState.enabled);
  }
  if (portInput && document.activeElement !== portInput) {
    portInput.value = String(remoteState.port);
  }
  if (urlInput && document.activeElement !== urlInput) {
    urlInput.value = remoteState.customBaseUrl;
  }
  if (qrBtn) {
    qrBtn.disabled = !remoteState.enabled;
  }
  const hasHttps = Boolean(remoteState.detectedTailscaleUrl || remoteState.customBaseUrl);
  $('#remote-loopback-row')?.classList.toggle('hidden', hasHttps);
  if (localCheck && hasHttps) localCheck.checked = false;

  renderTailscaleBlock();
  renderSessionsList();
}

async function runTailscaleProbe() {
  if (!remoteState.available || remoteState.tailscaleLoading) return;
  remoteState.tailscaleLoading = true;
  renderTailscaleBlock();
  try {
    const ts = await remoteDetectTailscale();
    remoteState.tailscale = ts;
    if (ts?.detectedHttpsUrl) remoteState.detectedTailscaleUrl = ts.detectedHttpsUrl;
    if (ts?.suggestedCommand) remoteState.suggestedCommand = ts.suggestedCommand;
    const status = await remoteGetStatus();
    if (status) applyStatus(status);
  } catch {
    remoteState.tailscale = null;
  } finally {
    remoteState.tailscaleLoading = false;
    renderModal();
  }
}

export async function openRemoteAccessDialog() {
  if (!remoteState.available) return;
  const dialog = $('#remote-access-dialog');
  if (!dialog) return;
  setFieldError('#remote-config-error', '');
  setFieldError('#remote-qr-error', '');
  try {
    const status = await remoteGetStatus();
    if (status) applyStatus(status);
  } catch { /* keep cached */ }
  if (!dialog.open) dialog.showModal();
  void runTailscaleProbe();
  if (!remoteState.pollTimer) {
    remoteState.pollTimer = window.setInterval(async () => {
      if (!dialog.open) {
        clearInterval(remoteState.pollTimer);
        remoteState.pollTimer = null;
        return;
      }
      try {
        const status = await remoteGetStatus();
        if (status) applyStatus(status);
      } catch { /* ignore */ }
    }, 3000);
  }
}

export function buildRemoteMenuItems() {
  const hidden = () => !remoteState.available;
  return [
    {
      id: 'remote-access-open',
      label: 'Acceso remoto (móvil)…',
      icon: 'link',
      hint: () => (remoteState.enabled ? 'Activo' : 'Inactivo'),
      title: 'Configurar acceso remoto de solo lectura mediante QR y Tailscale Serve.',
      hidden,
      run: () => void openRemoteAccessDialog(),
    },
  ];
}

export function initRemoteControls({ onChange } = {}) {
  onChangeCallback = onChange || null;

  for (const btn of document.querySelectorAll('[data-remote-open]')) {
    btn.addEventListener('click', () => void openRemoteAccessDialog());
  }

  const dialog = $('#remote-access-dialog');
  $('#remote-close-btn')?.addEventListener('click', () => dialog?.close());
  dialog?.addEventListener('close', () => {
    if (remoteState.pollTimer) {
      clearInterval(remoteState.pollTimer);
      remoteState.pollTimer = null;
    }
  });

  $('#remote-enabled-toggle')?.addEventListener('change', async (ev) => {
    const input = ev.currentTarget;
    input.disabled = true;
    setFieldError('#remote-config-error', '');
    try {
      const portVal = Number.parseInt($('#remote-port-input')?.value || '', 10);
      const next = await remoteSetEnabled(input.checked, Number.isFinite(portVal) ? portVal : null);
      applyStatus(next);
      showNotice(next.enabled ? `Acceso remoto activo en 127.0.0.1:${next.port}.` : 'Acceso remoto desactivado.');
    } catch (err) {
      input.checked = !input.checked;
      setFieldError('#remote-config-error', String(err));
    } finally { input.disabled = false; }
  });

  const validatePortInput = () => {
    const raw = Number.parseInt($('#remote-port-input')?.value || '', 10);
    if (!Number.isFinite(raw) || raw < 1024 || raw > 65535) {
      setFieldError('#remote-config-error', 'El puerto debe ser un número entre 1024 y 65535.');
      return null;
    }
    setFieldError('#remote-config-error', '');
    return raw;
  };
  $('#remote-port-input')?.addEventListener('blur', validatePortInput);

  $('#remote-config-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const port = validatePortInput();
    if (port === null) return;
    const saveBtn = $('#remote-save-config');
    if (saveBtn) saveBtn.disabled = true;
    try {
      const customBaseUrl = ($('#remote-url-input')?.value || '').trim() || null;
      applyStatus(await remoteUpdateConfig({ port, customBaseUrl }));
      showNotice('Configuración de Acceso Remoto guardada.');
      void runTailscaleProbe();
    } catch (err) { setFieldError('#remote-config-error', String(err)); }
    finally { if (saveBtn) saveBtn.disabled = false; }
  });

  $('#remote-ts-refresh')?.addEventListener('click', () => void runTailscaleProbe());
  $('#remote-ts-copy')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    try {
      await navigator.clipboard.writeText(remoteState.suggestedCommand);
      btn.classList.add('is-copied');
      btn.textContent = 'Copiado';
      setTimeout(() => { btn.classList.remove('is-copied'); btn.textContent = 'Copiar'; }, 1400);
    } catch { showNotice('No se pudo copiar al portapapeles.', true); }
  });

  $('#remote-generate-qr')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    setFieldError('#remote-qr-error', '');
    try {
      const allowLoopback = Boolean($('#remote-allow-loopback')?.checked);
      const qr = await remoteGeneratePairingQr(allowLoopback);
      remoteState.qr = qr;
      renderSvgSafely($('#remote-qr-box'), qr.qrSvg);
      const originLabel = $('#remote-qr-origin');
      if (originLabel) {
        originLabel.textContent = qr.isHttps
          ? `Destino privado HTTPS: ${qr.baseUrl}`
          : `Solo prueba local en este equipo: ${qr.baseUrl}`;
      }
      $('#remote-qr-stage')?.classList.remove('hidden');
      if (remoteState.countdownTimer) clearInterval(remoteState.countdownTimer);
      updateQrCountdown();
      remoteState.countdownTimer = window.setInterval(updateQrCountdown, 1000);
    } catch (err) {
      setFieldError('#remote-qr-error', String(err));
    } finally {
      btn.disabled = !remoteState.enabled;
    }
  });

  $('#remote-revoke-all')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    try {
      applyStatus(await remoteRevokeAllSessions());
      clearQrDisplay();
      showNotice('Todas las sesiones remotas han sido revocadas.');
    } catch (err) {
      showNotice(String(err), true);
    } finally {
      renderSessionsList();
    }
  });

  void initRuntime().then(async (rt) => {
    remoteState.available = Boolean(rt?.isTauri);
    paintHeaderTriggers();
    if (remoteState.available) {
      try { applyStatus(await remoteGetStatus()); } catch { /* ignore */ }
    }
  });
}
