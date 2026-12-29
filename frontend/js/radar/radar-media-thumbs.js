/**
 * Lightweight CPU-backed thumbnail cache for image nodes on the Live Radar Graph & tooltips.
 * Fetches authenticated bytes from `/api/workspace/media?observed=...` (strictly read-only),
 * rasterizes once onto a tiny CPU-backed canvas (immune to GPU eviction), and triggers a redraw.
 */
import { apiBlob } from '../api.js';
import { mediaKindFor } from '../media-viewer.js';
import { roundRectPath } from './radar-anim.js';
import { fileKey } from './radar-model.js';

const THUMB_W = 192;
const THUMB_H = 128;
/** Above what the agent cards can show at once: with less, each picture would push out another without end. */
const MAX_ENTRIES = 192;
/** A picture asked for this recently is on screen: dropping it would load it again, and again. */
const IN_USE_MS = 10_000;

const cache = new Map(); // key -> { status: 'loading' | 'ready' | 'error', canvas: HTMLCanvasElement | null, dataUrl: string }
/** Last picture of each file that loaded, shown while a newer version of it does. */
const latest = new Map();
const listeners = new Set();

export function onMediaThumbReady(cb) {
  listeners.add(cb);
}

function notifyReady() {
  for (const cb of listeners) cb();
}

function trimCache() {
  const limit = Date.now() - IN_USE_MS;
  for (const [key, entry] of cache) {
    if (cache.size <= MAX_ENTRIES) return;
    if (entry.usedAt < limit) cache.delete(key);
  }
}

function requestThumb(fullPath, version = '') {
  const file = fileKey(fullPath);
  const key = version ? `${file}|${version}` : file;
  if (!file || mediaKindFor(fullPath) !== 'image') return null;
  const existing = cache.get(key);
  if (existing) {
    existing.usedAt = Date.now();
    return existing;
  }

  trimCache();
  const entry = { status: 'loading', canvas: null, dataUrl: '', usedAt: Date.now() };
  cache.set(key, entry);

  const url = `/api/workspace/media?observed=${encodeURIComponent(fullPath)}`;
  void apiBlob(url).then(({ blob }) => {
    const objUrl = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      try {
        const c = document.createElement('canvas');
        c.width = THUMB_W;
        c.height = THUMB_H;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        const iw = img.naturalWidth || THUMB_W;
        const ih = img.naturalHeight || THUMB_H;
        // Center-crop cover fit into thumbnail box
        const scale = Math.max(THUMB_W / iw, THUMB_H / ih);
        const sw = THUMB_W / scale;
        const sh = THUMB_H / scale;
        const sx = (iw - sw) / 2;
        const sy = (ih - sh) / 2;
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, THUMB_W, THUMB_H);
        entry.canvas = c;
        try { entry.dataUrl = c.toDataURL('image/webp', 0.82); } catch { entry.dataUrl = ''; }
        entry.status = 'ready';
        latest.delete(file);
        latest.set(file, entry);
        if (latest.size > MAX_ENTRIES) latest.delete(latest.keys().next().value);
        notifyReady();
      } catch {
        entry.status = 'error';
      } finally {
        URL.revokeObjectURL(objUrl);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(objUrl);
      entry.status = 'error';
    };
    img.src = objUrl;
  }).catch(() => {
    entry.status = 'error';
  });

  return entry;
}

function readyThumb(fullPath, version) {
  const entry = requestThumb(fullPath, version);
  return entry?.status === 'ready' ? entry : latest.get(fileKey(fullPath));
}

/**
 * Draws a rounded image thumbnail at `(x, y, w, h)` on the graph canvas.
 * Returns `true` if the thumbnail was drawn, `false` while loading or unavailable.
 */
export function drawMediaThumb(ctx, fullPath, x, y, w, h, radius, borderColor, version = '') {
  const entry = readyThumb(fullPath, version);
  if (!entry?.canvas) return false;
  ctx.save();
  roundRectPath(ctx, x, y, w, h, radius);
  ctx.clip();
  ctx.drawImage(entry.canvas, 0, 0, THUMB_W, THUMB_H, x, y, w, h);
  ctx.restore();
  if (borderColor) {
    ctx.save();
    roundRectPath(ctx, x, y, w, h, radius);
    ctx.strokeStyle = borderColor;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
  }
  return true;
}

/** Returns a cached `data:` URL preview (or `''` while loading). Another `version` reads the file again. */
export function getMediaThumbDataUrl(fullPath, version = '') {
  return readyThumb(fullPath, version)?.dataUrl || '';
}
