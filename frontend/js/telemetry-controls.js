/**
 * Local Telemetry Hub & Hooks Settings Assistant (read-only, copy-only, opt-in) + ES/EN switcher.
 * Never modifies third-party configuration files automatically (`ADR-0009`).
 */
import { api, post } from './api.js';
import { $, element } from './dom.js';
import { getAvailableLocales, getLocalePref, onLocaleChange, setLocale, t } from './i18n.js';
import { copyText, showNotice } from './ui.js';

const PROVIDERS = ['claude', 'vscode', 'gemini', 'antigravity', 'codex', 'cursor'];

const state = {
  status: null,
  token: null,
  activeProvider: 'claude',
  pollTimer: null,
};

function currentPort() {
  return state.status?.activePort || state.status?.configuredPort || 4318;
}

function authHeaderLine(style) {
  if (!state.status?.requireToken) return '';
  const tok = state.token || '<ASTEROIDE_HOOK_TOKEN>';
  if (style === 'otel') return `\nOTEL_EXPORTER_OTLP_HEADERS="X-Asteroide-Hook-Token=${tok}"`;
  return ` --token "${tok}"`;
}

function buildSnippets(provider) {
  const port = currentPort();
  const base = `http://127.0.0.1:${port}`;
  const otelAuth = authHeaderLine('otel');
  const cliAuth = authHeaderLine('cli');

  const envMap = {
    claude: `# Claude Code (OpenTelemetry OTLP/HTTP JSON on 127.0.0.1)\nCLAUDE_CODE_ENABLE_TELEMETRY=1\nOTEL_METRICS_EXPORTER=otlp\nOTEL_LOGS_EXPORTER=otlp\nOTEL_EXPORTER_OTLP_PROTOCOL=http/json\nOTEL_EXPORTER_OTLP_ENDPOINT=${base}${otelAuth}`,
    vscode: `// VS Code settings.json (GitHub Copilot / OTel local export)\n{\n  "github.copilot.chat.telemetry.otlpEndpoint": "${base}/v1/traces",\n  "otel.exporter.otlp.protocol": "http/json"\n}`,
    gemini: `# Gemini CLI (OTLP HTTP or local JSONL file)\nGEMINI_TELEMETRY_ENABLED=true\nGEMINI_TELEMETRY_TARGET=local\nGEMINI_TELEMETRY_OTLP_ENDPOINT=${base}\nOTEL_EXPORTER_OTLP_PROTOCOL=http/json${otelAuth}`,
    antigravity: `# Antigravity / agy CLI (OTLP HTTP on 127.0.0.1)\nOTEL_EXPORTER_OTLP_ENDPOINT=${base}\nOTEL_EXPORTER_OTLP_PROTOCOL=http/json\nOTEL_SERVICE_NAME=antigravity${otelAuth}`,
    codex: `# Codex CLI (OpenTelemetry OTLP/HTTP)\nOTEL_EXPORTER_OTLP_ENDPOINT=${base}\nOTEL_EXPORTER_OTLP_PROTOCOL=http/json\nOTEL_SERVICE_NAME=codex${otelAuth}`,
    cursor: `# Cursor (OTLP/HTTP endpoint on loopback)\nOTEL_EXPORTER_OTLP_ENDPOINT=${base}\nOTEL_EXPORTER_OTLP_PROTOCOL=http/json\nOTEL_SERVICE_NAME=cursor${otelAuth}`,
  };

  const hooksMap = {
    claude: JSON.stringify({
      hooks: {
        PreToolUse: [{ hooks: [{ type: 'http', url: `${base}/hooks/claude` }] }],
        PostToolUse: [{ hooks: [{ type: 'http', url: `${base}/hooks/claude` }] }],
        PostToolUseFailure: [{ hooks: [{ type: 'http', url: `${base}/hooks/claude` }] }],
        PermissionRequest: [{ hooks: [{ type: 'http', url: `${base}/hooks/claude` }] }],
        SubagentStart: [{ hooks: [{ type: 'http', url: `${base}/hooks/claude` }] }],
        SubagentStop: [{ hooks: [{ type: 'http', url: `${base}/hooks/claude` }] }],
        WorktreeCreate: [{ hooks: [{ type: 'http', url: `${base}/hooks/claude` }] }],
        WorktreeRemove: [{ hooks: [{ type: 'http', url: `${base}/hooks/claude` }] }],
        PostCompact: [{ hooks: [{ type: 'http', url: `${base}/hooks/claude` }] }],
        Stop: [{ hooks: [{ type: 'http', url: `${base}/hooks/claude` }] }],
      },
    }, null, 2),
    vscode: JSON.stringify({
      hooks: {
        PreToolUse: [{ type: 'http', url: `${base}/hooks/copilot` }],
        PostToolUse: [{ type: 'http', url: `${base}/hooks/copilot` }],
        Stop: [{ type: 'http', url: `${base}/hooks/copilot` }],
      },
    }, null, 2),
    gemini: JSON.stringify({
      hooks: {
        BeforeTool: [{ command: `asteroide-cli hook-bridge --provider gemini_cli --port ${port}${cliAuth}` }],
        AfterTool: [{ command: `asteroide-cli hook-bridge --provider gemini_cli --port ${port}${cliAuth}` }],
        SessionStart: [{ command: `asteroide-cli hook-bridge --provider gemini_cli --port ${port}${cliAuth}` }],
        SessionEnd: [{ command: `asteroide-cli hook-bridge --provider gemini_cli --port ${port}${cliAuth}` }],
      },
    }, null, 2),
    antigravity: JSON.stringify({
      hooks: {
        PreToolUse: [{ command: `asteroide-cli hook-bridge --provider antigravity --port ${port}${cliAuth}` }],
        PostToolUse: [{ command: `asteroide-cli hook-bridge --provider antigravity --port ${port}${cliAuth}` }],
        PermissionRequest: [{ command: `asteroide-cli hook-bridge --provider antigravity --port ${port}${cliAuth}` }],
      },
    }, null, 2),
    codex: JSON.stringify({
      notify: ['asteroide-cli', 'hook-bridge', '--provider', 'codex', '--port', String(port)],
    }, null, 2),
    cursor: JSON.stringify({
      version: 1,
      hooks: {
        beforeShellExecution: [{ command: `asteroide-cli hook-bridge --provider cursor --port ${port}${cliAuth}` }],
        beforeReadFile: [{ command: `asteroide-cli hook-bridge --provider cursor --port ${port}${cliAuth}` }],
        afterFileEdit: [{ command: `asteroide-cli hook-bridge --provider cursor --port ${port}${cliAuth}` }],
        beforeMCPExecution: [{ command: `asteroide-cli hook-bridge --provider cursor --port ${port}${cliAuth}` }],
        afterMCPExecution: [{ command: `asteroide-cli hook-bridge --provider cursor --port ${port}${cliAuth}` }],
        stop: [{ command: `asteroide-cli hook-bridge --provider cursor --port ${port}${cliAuth}` }],
      },
    }, null, 2),
  };

  return {
    env: envMap[provider] || envMap.claude,
    hooks: hooksMap[provider] || hooksMap.claude,
  };
}

function renderStatus() {
  const st = state.status;
  const pill = $('#telemetry-listener-pill');
  const countersEl = $('#telemetry-counters-grid');
  const detectedEl = $('#telemetry-detected-files');
  const tokenBox = $('#telemetry-token-box');
  const tokenVal = $('#telemetry-token-value');

  if (pill) {
    if (!st || !st.listening) {
      pill.textContent = t('telemetry.statusInactive');
      pill.dataset.tone = 'muted';
    } else if (st.fallbackUsed) {
      pill.textContent = t('telemetry.statusFallback', { addr: st.bindAddress });
      pill.dataset.tone = 'warn';
    } else {
      pill.textContent = t('telemetry.statusActive', { addr: st.bindAddress });
      pill.dataset.tone = 'ok';
    }
  }

  for (const chip of document.querySelectorAll('[data-telemetry-open]')) {
    chip.classList.toggle('active', Boolean(st?.listening));
    chip.title = st?.listening
      ? t('telemetry.statusActive', { addr: st.bindAddress })
      : t('telemetry.statusInactive');
  }

  if (countersEl && st?.counters) {
    const c = st.counters;
    const rows = [
      [t('telemetry.sourceOtlp'), c.otlp || 0],
      [t('telemetry.sourceHooks'), c.hooks || 0],
      [t('telemetry.sourceMcp'), c.mcpProgress || 0],
      [t('telemetry.sourceFiles'), c.otelFiles || 0],
      [t('telemetry.sourceTranscripts'), c.transcripts || 0],
      [t('telemetry.sourceDedup'), c.deduplicated || 0],
    ];
    countersEl.replaceChildren(...rows.map(([label, val]) => {
      const box = element('div', 'telemetry-counter-box');
      box.append(element('strong', 'radar-mono', String(val)), element('span', 'muted', label));
      return box;
    }));
  }

  if (detectedEl) {
    const list = st?.detectedOtelFiles || [];
    detectedEl.textContent = list.length
      ? t('telemetry.detectedFiles', { list: list.join(', ') })
      : t('telemetry.detectedNone');
  }

  const showTok = Boolean(st?.requireToken && state.token);
  tokenBox?.classList.toggle('hidden', !showTok);
  if (tokenVal && showTok) tokenVal.textContent = state.token;
}

function renderSnippets() {
  const tabs = $('#telemetry-provider-tabs');
  if (tabs) {
    tabs.replaceChildren(...PROVIDERS.map((id) => {
      const btn = element('button', `telemetry-tab-btn${id === state.activeProvider ? ' active' : ''}`, t(`telemetry.providers.${id}`));
      btn.type = 'button';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', String(id === state.activeProvider));
      btn.onclick = () => {
        state.activeProvider = id;
        renderSnippets();
      };
      return btn;
    }));
  }
  const { env, hooks } = buildSnippets(state.activeProvider);
  const envCode = $('#telemetry-snippet-env');
  const hooksCode = $('#telemetry-snippet-hooks');
  if (envCode) envCode.textContent = env;
  if (hooksCode) hooksCode.textContent = hooks;
}

function renderLanguagePicker() {
  const host = $('#telemetry-lang-group');
  const activePref = getLocalePref();
  if (!host) return;
  const options = [
    { code: 'auto', label: t('settings.languageAuto') },
    ...getAvailableLocales().map((loc) => ({ code: loc.code, label: loc.nativeName || loc.name || loc.code })),
  ];
  host.replaceChildren(...options.map((opt) => {
    const on = opt.code === activePref;
    const btn = element('button', `telemetry-lang-btn${on ? ' active' : ''}`, opt.label);
    btn.type = 'button';
    btn.dataset.localePick = opt.code;
    btn.setAttribute('aria-pressed', String(on));
    btn.addEventListener('click', async () => {
      await setLocale(opt.code);
      renderLanguagePicker();
      renderStatus();
      renderSnippets();
      try {
        await post('/api/telemetry/config', { locale: opt.code });
      } catch { /* keep localStorage locale */ }
    });
    return btn;
  }));
}

function syncFormFromStatus() {
  const st = state.status;
  if (!st) return;
  const portInput = $('#telemetry-port-input');
  const tokCheck = $('#telemetry-require-token');
  const filesArea = $('#telemetry-local-files');
  if (portInput && document.activeElement !== portInput) portInput.value = String(st.configuredPort || 4318);
  if (tokCheck) tokCheck.checked = Boolean(st.requireToken);
  if (filesArea && document.activeElement !== filesArea) {
    filesArea.value = (st.localOtelFiles || []).join('\n');
  }
}

export async function refreshTelemetryStatus() {
  try {
    const resp = await api('/api/telemetry/status');
    state.status = resp.status || null;
    state.token = resp.token || null;
    if (state.status?.locale && state.status.locale !== getLocalePref()) {
      // Only adopt server locale if user has not saved a local override yet.
      try {
        if (!localStorage.getItem('asteroide.locale')) await setLocale(state.status.locale);
      } catch { /* ignore */ }
    }
    renderStatus();
    syncFormFromStatus();
    renderSnippets();
  } catch { /* offline / booting */ }
}

export function openTelemetryModal() {
  const dlg = $('#telemetry-hub-dialog');
  if (!dlg) return;
  renderLanguagePicker();
  renderSnippets();
  if (!dlg.open) dlg.showModal();
  void refreshTelemetryStatus();
  clearInterval(state.pollTimer);
  state.pollTimer = setInterval(() => {
    if (dlg.open) void refreshTelemetryStatus();
  }, 3000);
}

export function buildTelemetryMenuItems() {
  return [
    {
      id: 'telemetry-hub',
      label: () => t('telemetry.menuItem'),
      hint: () => (state.status?.listening ? `:${currentPort()}` : t('common.disabled')),
      icon: 'activity',
      run: () => openTelemetryModal(),
    },
  ];
}

export function initTelemetryControls() {
  const dlg = $('#telemetry-hub-dialog');
  if (!dlg) return;

  for (const btn of document.querySelectorAll('[data-telemetry-open]')) {
    btn.addEventListener('click', () => openTelemetryModal());
  }
  $('#telemetry-close-btn')?.addEventListener('click', () => dlg.close());
  dlg.addEventListener('close', () => {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  });

  renderLanguagePicker();

  onLocaleChange(() => {
    renderLanguagePicker();
    renderStatus();
    renderSnippets();
  });

  // Config save form
  $('#telemetry-config-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const saveBtn = $('#telemetry-save-btn');
    const port = Number($('#telemetry-port-input')?.value || 4318);
    const requireToken = Boolean($('#telemetry-require-token')?.checked);
    const files = String($('#telemetry-local-files')?.value || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      showNotice(t('errors.invalidPort'), true);
      return;
    }
    if (saveBtn) saveBtn.disabled = true;
    try {
      const resp = await post('/api/telemetry/config', {
        port,
        requireToken,
        localOtelFiles: files,
        locale: getLocalePref(),
      });
      state.status = resp.status;
      state.token = resp.token || null;
      renderStatus();
      renderSnippets();
      showNotice(resp.restartRequired ? `${t('telemetry.savedNotice')} ${t('telemetry.restartHint')}` : t('telemetry.savedNotice'));
    } catch (err) {
      showNotice(err.message, true);
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  });

  $('#telemetry-rotate-token')?.addEventListener('click', async () => {
    try {
      const resp = await post('/api/telemetry/config', { requireToken: true, rotateToken: true });
      state.status = resp.status;
      state.token = resp.token || null;
      renderStatus();
      renderSnippets();
      showNotice(t('telemetry.savedNotice'));
    } catch (err) {
      showNotice(err.message, true);
    }
  });

  $('#telemetry-copy-env')?.addEventListener('click', (e) => {
    void copyText($('#telemetry-snippet-env')?.textContent || '', e.currentTarget);
  });
  $('#telemetry-copy-hooks')?.addEventListener('click', (e) => {
    void copyText($('#telemetry-snippet-hooks')?.textContent || '', e.currentTarget);
  });
  $('#telemetry-copy-token')?.addEventListener('click', (e) => {
    if (state.token) void copyText(state.token, e.currentTarget);
  });

  void refreshTelemetryStatus();
}
