/**
 * Theme bootstrap. Loaded synchronously in <head>, before the first paint and before the stylesheets,
 * so the correct palette (cosmic, gray, or light) is applied with no flash. Exposes window.SWETheme for the app shell.
 */
(function () {
  var KEY = 'swe-theme';
  var media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;

  function stored() {
    try { return localStorage.getItem(KEY); } catch (_) { return null; }
  }
  function preferred() {
    var value = stored();
    if (value === 'cosmic' || value === 'gray' || value === 'light') return value;
    if (value === 'dark') return 'cosmic';
    return media && media.matches ? 'light' : 'cosmic';
  }
  function metaColor(theme) {
    if (theme === 'light') return '#f4f6f8';
    if (theme === 'gray') return '#161616';
    return '#0D0E15'; // cosmic
  }
  function current() {
    var dt = document.documentElement.dataset.theme;
    if (dt === 'light' || dt === 'gray' || dt === 'cosmic') return dt;
    if (dt === 'dark') return 'cosmic';
    return 'cosmic';
  }

  function apply(theme, persist) {
    var next = theme;
    if (next !== 'light' && next !== 'gray' && next !== 'cosmic') {
      next = (theme === 'light') ? 'light' : (theme === 'gray' ? 'gray' : 'cosmic');
    }
    document.documentElement.dataset.theme = next;
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', metaColor(next));
    if (persist) { try { localStorage.setItem(KEY, next); } catch (_) { /* storage unavailable */ } }
  }

  /** Toggle between the 3 themes (cosmic -> gray -> light -> cosmic) with a brief cross-fade. */
  function toggle() {
    var root = document.documentElement;
    root.classList.add('theme-transition');
    var cur = current();
    var next;
    if (cur === 'cosmic') next = 'gray';
    else if (cur === 'gray') next = 'light';
    else next = 'cosmic';

    apply(next, true);
    window.setTimeout(function () { root.classList.remove('theme-transition'); }, 320);
    return next;
  }

  apply(preferred(), false);
  if (media) {
    var onSystem = function () { if (!stored()) apply(preferred(), false); };
    if (media.addEventListener) media.addEventListener('change', onSystem);
    else if (media.addListener) media.addListener(onSystem);
  }

  window.SWETheme = {
    get: current,
    set: function (theme, persist) { apply(theme, persist !== false); },
    toggle: toggle,
    apply: apply,
  };
})();
