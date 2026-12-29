/**
 * Official provider logos (Lobe Icons, MIT: `vendor/lobe/LICENSE.txt`) for the DOM and the canvases.
 * Color logos are images; one-color logos are masks, so they take the color of the theme.
 */
const BASE = '/vendor/lobe/';

const LOGOS = {
  claude: { src: `${BASE}claudecode-color.svg` },
  codex: { src: `${BASE}codex-color.svg` },
  antigravity: { src: `${BASE}antigravity-color.svg` },
  gemini_cli: { src: `${BASE}geminicli-color.svg` },
  gemini: { src: `${BASE}gemini-color.svg` },
  copilot: { src: `${BASE}githubcopilot.svg`, mono: true },
  cursor: { src: `${BASE}cursor.svg`, mono: true },
  opencode: { src: `${BASE}opencode.svg`, mono: true },
  orchestrator: { src: '/icon.svg' },
};

export function hasLogo(provider) {
  return Object.hasOwn(LOGOS, provider);
}

/** Logo element; decorative, so the provider name must be next to it or in `title`. */
export function providerLogo(provider, className = '') {
  const logo = LOGOS[provider];
  const node = document.createElement('span');
  node.className = `brand-logo${className ? ` ${className}` : ''}`;
  node.setAttribute('aria-hidden', 'true');
  if (!logo) {
    node.classList.add('brand-logo-unknown');
    node.textContent = String(provider || '?').slice(0, 1).toUpperCase();
    return node;
  }
  if (logo.mono) {
    node.classList.add('brand-logo-mono');
    node.style.maskImage = `url("${logo.src}")`;
    node.style.webkitMaskImage = `url("${logo.src}")`;
  } else {
    const img = document.createElement('img');
    img.src = logo.src;
    img.alt = '';
    img.draggable = false;
    node.append(img);
  }
  return node;
}

const RASTER = 128;
const images = new Map();
const tinted = new Map();
const waiting = new Set();

/** Views without an animation loop ask to be drawn again once a logo arrives. */
export function onLogoReady(redraw) {
  waiting.add(redraw);
}

function isCanvasValid(canvas) {
  if (!canvas || canvas.width !== RASTER || canvas.height !== RASTER) return false;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return false;
  if (typeof ctx.isContextLost === 'function' && ctx.isContextLost()) return false;
  return true;
}

function rasterizeImage(img) {
  const canvas = document.createElement('canvas');
  canvas.width = RASTER;
  canvas.height = RASTER;
  // CPU-backed 2D surface prevents Chromium/WebView2 GPU texture eviction during long idle runs.
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.clearRect(0, 0, RASTER, RASTER);
  ctx.drawImage(img, 0, 0, RASTER, RASTER);
  return canvas;
}

function bitmap(src) {
  let entry = images.get(src);
  if (entry) {
    if (entry.img && (!entry.canvas || !isCanvasValid(entry.canvas))) {
      entry.canvas = rasterizeImage(entry.img);
      tinted.clear();
    }
    return entry.canvas;
  }
  entry = { canvas: null, img: null };
  images.set(src, entry);
  const img = new Image();
  img.onload = () => {
    // Rasterized once onto a stable CPU-backed surface: some logos carry blur filters.
    entry.img = img;
    entry.canvas = rasterizeImage(img);
    tinted.clear();
    for (const redraw of waiting) redraw();
  };
  img.onerror = () => {
    if (images.get(src) === entry) images.delete(src);
  };
  img.src = src;
  return null;
}

function tint(src, base, color) {
  const key = `${src}|${color}`;
  let canvas = tinted.get(key);
  if (isCanvasValid(canvas)) return canvas;
  canvas = document.createElement('canvas');
  canvas.width = RASTER;
  canvas.height = RASTER;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(base, 0, 0);
  ctx.globalCompositeOperation = 'source-in';
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, RASTER, RASTER);
  tinted.set(key, canvas);
  return canvas;
}

/** Draws the logo centered at (cx, cy). Returns false while it is still loading. */
export function drawLogo(ctx, provider, cx, cy, size, color) {
  const logo = LOGOS[provider];
  if (!logo) return false;
  const base = bitmap(logo.src);
  if (!base) return false;
  ctx.drawImage(logo.mono ? tint(logo.src, base, color) : base, cx - size / 2, cy - size / 2, size, size);
  return true;
}

// Asked for as the page loads: later they would queue behind the slow first reading of token usage.
if (typeof Image === 'function') {
  for (const { src } of Object.values(LOGOS)) bitmap(src);
}
