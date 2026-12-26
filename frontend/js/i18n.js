/**
 * Lightweight ES/EN internationalization module (`D-035`).
 * Shared across Desktop Orchestrator, Radar, PiP Mini-HUD, and Read-Only Mobile PWA.
 * Zero external dependencies; loads `/locales/<lang>.json` and hydrates `[data-i18n*]` elements.
 */

const STORAGE_KEY = 'asteroide.locale';
const SUPPORTED = ['es', 'en'];

let currentLocale = readSavedLocale();
const catalogs = new Map();
const listeners = new Set();
let initPromise = null;

function readSavedLocale() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved && SUPPORTED.includes(saved)) return saved;
  } catch { /* storage unavailable */ }
  return 'es';
}

function lookup(dict, key) {
  if (!dict || !key) return undefined;
  const parts = String(key).split('.');
  let cur = dict;
  for (const part of parts) {
    if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, part)) {
      cur = cur[part];
    } else {
      return undefined;
    }
  }
  return typeof cur === 'string' ? cur : undefined;
}

function interpolate(template, vars) {
  if (!vars) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, k) =>
    vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : `{${k}}`,
  );
}

async function fetchCatalog(lang) {
  if (catalogs.has(lang)) return catalogs.get(lang);
  try {
    const resp = await fetch(`/locales/${lang}.json`, { cache: 'no-cache' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    catalogs.set(lang, data);
    return data;
  } catch {
    return catalogs.get(lang) || null;
  }
}

export function getLocale() {
  return currentLocale;
}

export async function initI18n(preferredLocale) {
  if (preferredLocale && SUPPORTED.includes(preferredLocale)) {
    currentLocale = preferredLocale;
  }
  if (!initPromise) {
    initPromise = (async () => {
      await Promise.all([fetchCatalog('es'), fetchCatalog('en')]);
      document.documentElement.lang = currentLocale;
      applyTranslations(document);
    })();
  }
  await initPromise;
  return currentLocale;
}

export async function setLocale(lang) {
  const next = SUPPORTED.includes(lang) ? lang : 'es';
  currentLocale = next;
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch { /* storage unavailable */ }
  await fetchCatalog(next);
  document.documentElement.lang = next;
  applyTranslations(document);
  for (const cb of listeners) {
    try { cb(next); } catch { /* listener error */ }
  }
  return next;
}

export function onLocaleChange(callback) {
  listeners.add(callback);
  return () => listeners.delete(callback);
}

/** Translate a dot-key with optional `{var}` interpolation; falls back to Spanish then fallback/key. */
export function t(key, vars, fallback) {
  const active = catalogs.get(currentLocale);
  const es = catalogs.get('es');
  const raw = lookup(active, key) ?? lookup(es, key) ?? fallback ?? key;
  return interpolate(raw, vars);
}

/** Translate a Rust semantic state code (`running`, `waiting_human`, `compacted`, etc.). */
export function tState(code, fallback) {
  if (!code) return fallback || '';
  return t(`state.${code}`, null, fallback || code);
}

/** Translate a Rust `AgentPhase` code. */
export function tPhase(code, fallback) {
  if (!code) return fallback || '';
  return t(`phase.${code}`, null, fallback || code);
}

/** Apply `data-i18n`, `data-i18n-title`, `data-i18n-placeholder`, and `data-i18n-aria-label` across `root`. */
export function applyTranslations(root = document) {
  if (!root || !root.querySelectorAll) return;
  for (const el of root.querySelectorAll('[data-i18n]')) {
    const key = el.getAttribute('data-i18n');
    const val = t(key, null, '');
    if (val) el.textContent = val;
  }
  for (const el of root.querySelectorAll('[data-i18n-title]')) {
    const key = el.getAttribute('data-i18n-title');
    const val = t(key, null, '');
    if (val) el.title = val;
  }
  for (const el of root.querySelectorAll('[data-i18n-placeholder]')) {
    const key = el.getAttribute('data-i18n-placeholder');
    const val = t(key, null, '');
    if (val) el.placeholder = val;
  }
  for (const el of root.querySelectorAll('[data-i18n-aria-label]')) {
    const key = el.getAttribute('data-i18n-aria-label');
    const val = t(key, null, '');
    if (val) el.setAttribute('aria-label', val);
  }
  for (const el of root.querySelectorAll('[data-i18n-name]')) {
    const key = el.getAttribute('data-i18n-name');
    const val = t(key, null, '');
    if (val) el.dataset.name = val;
  }
}

// Listen for cross-window language changes (e.g. main window -> PiP via localStorage storage event).
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('storage', (e) => {
    if (e.key === STORAGE_KEY && e.newValue && SUPPORTED.includes(e.newValue) && e.newValue !== currentLocale) {
      void setLocale(e.newValue);
    }
  });
}
