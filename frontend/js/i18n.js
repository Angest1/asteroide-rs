/**
 * Auto-detectable, extensible internationalization engine (SRP).
 * Shared across Desktop Orchestrator, Live Radar, PiP Mini-HUD, and Read-Only Mobile PWA.
 *
 * - Default preference: `auto` (detects OS/browser language; falls back safely to `en`).
 * - Canonical fallback: `en.json` (every missing or empty key merges from English).
 * - Supports `{var}` named interpolation, simple singular/plural (`tPlural`), and
 *   community locales discovered from `<appDataDir>/locales/*.json`.
 */

import { apiUrl, authHeaders, getRuntime, listenTauriEvent, setNativeWindowTitle, syncNativeLocale } from './runtime-bridge.js';

const STORAGE_KEY = 'asteroide.locale';
const FALLBACK_LOCALE = 'en';
const DEFAULT_BUILTIN = [
  { code: 'en', name: 'English', nativeName: 'English', direction: 'ltr', builtin: true },
  { code: 'es', name: 'Spanish', nativeName: 'Español', direction: 'ltr', builtin: true },
];

let localePref = readSavedLocalePref();
let activeLocale = FALLBACK_LOCALE;
let availableLocales = [...DEFAULT_BUILTIN];
let localesDir = '';
const catalogs = new Map();
const listeners = new Set();
let initPromise = null;
let tauriListenerBound = false;

function isValidCode(raw) {
  return typeof raw === 'string' && /^[a-z]{2,3}(-[a-z0-9]{2,4})?$/i.test(raw.trim());
}

function normalizePref(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  if (!clean || clean === 'auto') return 'auto';
  return isValidCode(clean) ? clean : 'auto';
}

function readSavedLocalePref() {
  try {
    const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null;
    if (saved) return normalizePref(saved);
  } catch { /* storage unavailable */ }
  return 'auto';
}

/** Pure helper: deep-merge `overlay` onto `base`, inheriting non-empty strings from `base`. */
export function deepMergeCatalog(base, overlay) {
  if (!base || typeof base !== 'object' || Array.isArray(base)) return overlay ?? base;
  if (!overlay || typeof overlay !== 'object' || Array.isArray(overlay)) return base;
  const out = {};
  for (const key of Object.keys(base)) {
    const bVal = base[key];
    const oVal = overlay[key];
    if (oVal === undefined || oVal === null) {
      out[key] = bVal;
    } else if (typeof bVal === 'object' && !Array.isArray(bVal) && typeof oVal === 'object' && !Array.isArray(oVal)) {
      out[key] = deepMergeCatalog(bVal, oVal);
    } else if (typeof bVal === 'string' && typeof oVal === 'string') {
      out[key] = oVal.trim() ? oVal : bVal;
    } else {
      out[key] = oVal;
    }
  }
  for (const key of Object.keys(overlay)) {
    if (!Object.prototype.hasOwnProperty.call(out, key)) out[key] = overlay[key];
  }
  return out;
}

/** Pure helper: resolve OS/browser languages (`es-CL`, `en-US`, etc.) against available locale codes. */
export function detectSystemLocale(availableCodes = ['en', 'es'], navigatorLangs) {
  const codes = new Set(availableCodes.map((c) => String(c).toLowerCase()));
  const candidates = Array.isArray(navigatorLangs)
    ? navigatorLangs
    : (typeof navigator !== 'undefined'
      ? [...(Array.isArray(navigator.languages) ? navigator.languages : []), navigator.language]
      : []);
  for (const raw of candidates) {
    if (!raw || typeof raw !== 'string') continue;
    const norm = raw.trim().toLowerCase().replace(/_/g, '-');
    if (codes.has(norm)) return norm;
    const base = norm.split('-')[0];
    if (codes.has(base)) return base;
  }
  return codes.has(FALLBACK_LOCALE) ? FALLBACK_LOCALE : (availableCodes[0] || FALLBACK_LOCALE);
}

/** Pure helper: dot-path lookup inside a nested catalog object. */
export function lookupKey(dict, key) {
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

/** Pure helper: named `{var}` interpolation. */
export function interpolate(template, vars) {
  if (!vars || typeof template !== 'string') return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, k) =>
    vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : `{${k}}`,
  );
}

function isMobilePage() {
  return typeof document !== 'undefined' && Boolean(document.body?.classList?.contains('m-body'));
}

function localesListEndpoint() {
  return isMobilePage() ? '/remote/api/locales' : apiUrl('/api/locales');
}

function localeCatalogEndpoint(code) {
  const safe = encodeURIComponent(code);
  return isMobilePage() ? `/remote/api/locales/${safe}` : apiUrl(`/api/locales/${safe}`);
}

async function discoverAvailableLocales() {
  try {
    const headers = isMobilePage() ? {} : authHeaders();
    const resp = await fetch(localesListEndpoint(), { cache: 'no-cache', headers });
    if (!resp.ok) return;
    const data = await resp.json();
    if (Array.isArray(data?.locales) && data.locales.length) {
      availableLocales = data.locales;
    }
    if (typeof data?.localesDir === 'string') {
      localesDir = data.localesDir;
    }
  } catch { /* fallback to built-ins */ }
}

async function fetchCatalog(code) {
  const norm = String(code || FALLBACK_LOCALE).toLowerCase();
  if (catalogs.has(norm)) return catalogs.get(norm);

  const tryUrls = [
    { url: localeCatalogEndpoint(norm), headers: isMobilePage() ? {} : authHeaders() },
    { url: `/locales/${encodeURIComponent(norm)}.json`, headers: {} },
  ];
  for (const { url, headers } of tryUrls) {
    try {
      const resp = await fetch(url, { cache: 'no-cache', headers });
      if (!resp.ok) continue;
      const data = await resp.json();
      if (data && typeof data === 'object') {
        const baseEn = norm === FALLBACK_LOCALE ? null : catalogs.get(FALLBACK_LOCALE);
        const merged = baseEn ? deepMergeCatalog(baseEn, data) : data;
        catalogs.set(norm, merged);
        return merged;
      }
    } catch { /* try next URL */ }
  }
  return catalogs.get(norm) || null;
}

function resolveEffectiveLocale(pref) {
  const codes = availableLocales.map((l) => l.code);
  if (pref === 'auto') return detectSystemLocale(codes);
  if (codes.includes(pref)) return pref;
  const base = pref.split('-')[0];
  if (codes.includes(base)) return base;
  return FALLBACK_LOCALE;
}

function syncDocumentAndTitle() {
  if (typeof document === 'undefined') return;
  const meta = availableLocales.find((l) => l.code === activeLocale);
  document.documentElement.lang = activeLocale;
  document.documentElement.dir = meta?.direction === 'rtl' ? 'rtl' : 'ltr';

  let titleKey = 'app.windowTitle';
  if (document.body?.classList?.contains('pip-page')) titleKey = 'pip.title';
  else if (document.body?.classList?.contains('m-body')) titleKey = 'mobile.title';
  const nextTitle = t(titleKey, null, '');
  if (nextTitle) {
    document.title = nextTitle;
    if (getRuntime()?.isTauri && !document.body?.classList?.contains('m-body')) {
      void setNativeWindowTitle(nextTitle);
    }
  }
}

export function getLocale() { return activeLocale; }
export function getActiveLocale() { return activeLocale; }
export function getLocalePref() { return localePref; }
export function getAvailableLocales() { return availableLocales; }
export function getLocalesDir() { return localesDir; }

export async function refreshAvailableLocales() {
  await discoverAvailableLocales();
  return availableLocales;
}

export async function initI18n(preferredLocale) {
  if (preferredLocale) localePref = normalizePref(preferredLocale);
  if (!initPromise) {
    initPromise = (async () => {
      await fetchCatalog(FALLBACK_LOCALE);
      await discoverAvailableLocales();
      activeLocale = resolveEffectiveLocale(localePref);
      await fetchCatalog(activeLocale);
      syncDocumentAndTitle();
      applyTranslations(document);
      // What scripts painted before the catalogs arrived shows keys: paint it again.
      for (const cb of listeners) {
        try { cb(activeLocale, localePref); } catch { /* isolate listener error */ }
      }
      if (!tauriListenerBound && typeof window !== 'undefined') {
        tauriListenerBound = true;
        void listenTauriEvent('app://locale', (payload) => {
          if (typeof payload === 'string') {
            const nextPref = normalizePref(payload);
            if (nextPref !== localePref) void applyLocaleChange(nextPref, false);
          }
        });
      }
    })();
  }
  await initPromise;
  return activeLocale;
}

async function applyLocaleChange(nextPref, broadcast = true) {
  localePref = normalizePref(nextPref);
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEY, localePref);
  } catch { /* storage unavailable */ }
  await fetchCatalog(FALLBACK_LOCALE);
  await discoverAvailableLocales();
  activeLocale = resolveEffectiveLocale(localePref);
  catalogs.delete(activeLocale === FALLBACK_LOCALE ? '' : activeLocale);
  await fetchCatalog(activeLocale);
  syncDocumentAndTitle();
  applyTranslations(document);
  if (broadcast && getRuntime()?.isTauri) {
    void syncNativeLocale(localePref);
  }
  for (const cb of listeners) {
    try { cb(activeLocale, localePref); } catch { /* isolate listener error */ }
  }
  return activeLocale;
}

export async function setLocale(pref) {
  return applyLocaleChange(pref, true);
}

export const setLocalePref = setLocale;

export function onLocaleChange(callback) {
  listeners.add(callback);
  return () => listeners.delete(callback);
}

/** Register an in-memory catalog (primarily for unit tests and offline previews). */
export function registerCatalog(code, dict) {
  const norm = String(code || '').toLowerCase();
  if (!norm || !dict) return;
  const baseEn = norm === FALLBACK_LOCALE ? null : catalogs.get(FALLBACK_LOCALE);
  catalogs.set(norm, baseEn ? deepMergeCatalog(baseEn, dict) : dict);
}

/** Set active locale synchronously (for unit tests with pre-registered catalogs). */
export function setActiveLocaleSync(code) {
  activeLocale = String(code || FALLBACK_LOCALE).toLowerCase();
}

/** Translate a dot-key with optional `{var}` interpolation; falls back to English then `fallback` then `key`. */
export function t(key, vars, fallback) {
  const active = catalogs.get(activeLocale);
  const en = catalogs.get(FALLBACK_LOCALE);
  const raw = lookupKey(active, key) ?? lookupKey(en, key) ?? fallback ?? key;
  return interpolate(raw, vars);
}

/** Simple singular/plural helper: resolves `${baseKey}_one` vs `${baseKey}_other`. */
export function tPlural(baseKey, count, vars = {}, fallback) {
  const n = Number(count) || 0;
  const suffix = Math.abs(n) === 1 ? 'one' : 'other';
  const formattedCount = new Intl.NumberFormat(activeLocale).format(n);
  return t(`${baseKey}_${suffix}`, { count: formattedCount, rawCount: n, ...vars }, fallback);
}

/** Translate a Rust semantic state code (`running`, `waiting_human`, `compacted`, etc.). */
export function tState(code, fallback) {
  if (!code) return fallback || '';
  return t(`status.${code}`, null, t(`state.${code}`, null, fallback || code));
}

/** Translate a Rust `AgentPhase` code. */
export function tPhase(code, fallback) {
  if (!code) return fallback || '';
  return t(`phase.${code}`, null, fallback || code);
}

/** Hydrate `[data-i18n*]` elements under `root`. */
export function applyTranslations(root = typeof document !== 'undefined' ? document : null) {
  if (!root || !root.querySelectorAll) return;
  for (const el of root.querySelectorAll('[data-i18n]')) {
    const val = t(el.getAttribute('data-i18n'), null, '');
    if (val) el.textContent = val;
  }
  for (const el of root.querySelectorAll('[data-i18n-title]')) {
    const val = t(el.getAttribute('data-i18n-title'), null, '');
    if (val) el.title = val;
  }
  for (const el of root.querySelectorAll('[data-i18n-placeholder]')) {
    const val = t(el.getAttribute('data-i18n-placeholder'), null, '');
    if (val) el.placeholder = val;
  }
  for (const el of root.querySelectorAll('[data-i18n-aria-label]')) {
    const val = t(el.getAttribute('data-i18n-aria-label'), null, '');
    if (val) el.setAttribute('aria-label', val);
  }
  for (const el of root.querySelectorAll('[data-i18n-name]')) {
    const val = t(el.getAttribute('data-i18n-name'), null, '');
    if (val) el.dataset.name = val;
  }
}

// Cross-window propagation (e.g. main window -> PiP / tabs via localStorage storage event).
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('storage', (e) => {
    if (e.key === STORAGE_KEY && e.newValue) {
      const nextPref = normalizePref(e.newValue);
      if (nextPref !== localePref) void applyLocaleChange(nextPref, false);
    }
  });
}
