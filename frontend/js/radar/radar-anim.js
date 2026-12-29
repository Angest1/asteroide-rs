/**
 * Shared Animation (60 FPS while something moves), Theme Palette, Stable Ordering & Lightweight 3D Math.
 * Zero external dependencies — keeps the embedded Rust binary lean and CSP-safe.
 */
import { t as tr } from '../i18n.js';

let palette = null;

export function readRadarPalette() {
  const root = document.documentElement;
  const theme = `${root.getAttribute('data-theme')}|${root.className}`;
  if (palette?.theme === theme) return palette;
  const cs = getComputedStyle(document.documentElement);
  const bg = cs.getPropertyValue('--bg-deep').trim() || '#07080d';
  const isLight = isLightHex(bg);
  palette = {
    theme,
    isLight,
    bg,
    bgAlt: cs.getPropertyValue('--bg').trim() || (isLight ? '#f4f6fb' : '#0d0e15'),
    surface: cs.getPropertyValue('--surface').trim() || (isLight ? '#ffffff' : '#16192b'),
    surfaceRaised: cs.getPropertyValue('--surface-raised').trim() || (isLight ? '#eef1f8' : '#1d2138'),
    border: cs.getPropertyValue('--border').trim() || (isLight ? '#d5dce8' : '#242942'),
    borderLight: cs.getPropertyValue('--border-light').trim() || (isLight ? '#c3cde0' : '#2f3558'),
    text: cs.getPropertyValue('--text').trim() || (isLight ? '#121629' : '#f5f7fc'),
    muted: cs.getPropertyValue('--muted').trim() || (isLight ? '#5c6680' : '#929cb8'),
    accent: cs.getPropertyValue('--accent').trim() || '#60a5fa',
    read: cs.getPropertyValue('--info').trim() || '#38bdf8',
    write: cs.getPropertyValue('--diff-add').trim() || '#34d399',
    del: cs.getPropertyValue('--diff-del').trim() || '#f87171',
    exec: cs.getPropertyValue('--warning').trim() || '#fbbf24',
    think: isLight ? '#7c3aed' : '#c084fc',
    plan: isLight ? '#4f46e5' : '#818cf8',
    review: isLight ? '#be185d' : '#f472b6',
    gridDot: isLight ? 'rgba(92, 102, 128, 0.16)' : 'rgba(146, 156, 184, 0.13)',
  };
  return palette;
}

function isLightHex(color) {
  const m = String(color || '').trim().match(/^#([0-9a-f]{6})$/i);
  if (!m) return false;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) > 150;
}

const rgbCache = new Map();

export function hexToRgba(hex, alpha) {
  const key = String(hex || '').trim();
  let rgb = rgbCache.get(key);
  if (rgb === undefined) {
    const m = key.match(/^#([0-9a-f]{6})$/i);
    if (m) {
      const n = parseInt(m[1], 16);
      rgb = `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
    } else {
      rgb = '96, 165, 250';
    }
    if (rgbCache.size >= 256) rgbCache.clear();
    rgbCache.set(key, rgb);
  }
  return `rgba(${rgb}, ${alpha})`;
}

export function edgeColor(kind, pal) {
  if (kind === 'collision' || kind === 'tool_error') return pal.del;
  if (kind === 'edit' || kind === 'write') return pal.write;
  if (kind === 'exec' || kind === 'waiting_human') return pal.exec;
  if (kind === 'delete') return pal.del;
  if (kind === 'delegates' || kind === 'worktree_of') return pal.accent;
  if (kind === 'mcp_call' || kind === 'read' || kind === 'search') return pal.read;
  if (kind === 'batch_of') return pal.plan;
  if (kind === 'context_load') return pal.muted;
  return pal.borderLight;
}

export function phaseColor(phase, pal) {
  switch (phase) {
    case 'thinking': return pal.think;
    case 'planning': return pal.plan;
    case 'exploring': return pal.read;
    case 'editing': return pal.write;
    case 'running_command': return pal.exec;
    case 'waiting_human': return pal.exec;
    case 'waiting_input': return pal.exec;
    case 'reviewing': return pal.review;
    case 'error': return pal.del;
    default: return pal.muted;
  }
}

export function prefersReducedMotion() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches || false;
}

/** Layout size of a canvas. Unlike its bounding box, a CSS transform in course does not change it. */
export function canvasSize(canvas) {
  return { width: canvas.clientWidth, height: canvas.clientHeight };
}

export function fitCanvas(canvas, ctx) {
  const { width, height } = canvasSize(canvas);
  if (!width || !height) return false;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.round(width * dpr);
  const h = Math.round(height * dpr);
  // Assigning the size clears the canvas: only when it really changed.
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return true;
}

/** Release GPU/RAM backing pixels when a canvas view is hidden (`width = height = 0`). */
export function releaseCanvas(canvas) {
  if (!canvas) return;
  if (canvas.width !== 0) canvas.width = 0;
  if (canvas.height !== 0) canvas.height = 0;
}

/*
 * Commands can be thousands of characters long. Measuring them on every frame froze the views and
 * grew the memory of the page by hundreds of megabytes, so only what could be seen is measured, once.
 */
const fitted = new Map();

function remember(key, make) {
  let value = fitted.get(key);
  if (value === undefined) {
    value = make();
    if (fitted.size >= 3000) fitted.clear();
    fitted.set(key, value);
  }
  return value;
}

/** No glyph of these fonts is narrower than this, so nothing beyond it can ever be seen. */
const capacity = (maxWidth) => Math.ceil(Math.max(0, maxWidth) / 2.5) + 2;

/** Length of the longest start of `s` that fits, with `suffix` after it. */
function prefixLength(ctx, s, maxWidth, suffix) {
  let low = 0;
  let high = s.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (ctx.measureText(`${s.slice(0, mid).trimEnd()}${suffix}`).width <= maxWidth) low = mid;
    else high = mid - 1;
  }
  return low;
}

function cutEnd(ctx, s, maxWidth) {
  if (ctx.measureText(s).width <= maxWidth) return s;
  const keep = prefixLength(ctx, s, maxWidth, '…');
  return keep ? `${s.slice(0, keep).trimEnd()}…` : '';
}

/** Longest start of the text that fits in `maxWidth` with the current font. */
export function fitText(ctx, text, maxWidth) {
  if (maxWidth <= 0) return '';
  const s = String(text || '').slice(0, capacity(maxWidth));
  return remember(`e|${ctx.font}|${Math.round(maxWidth)}|${s}`, () => cutEnd(ctx, s, maxWidth));
}

/** For file names and paths: the cut goes in the middle, so the end and the extension stay. */
export function fitMiddle(ctx, text, maxWidth) {
  if (maxWidth <= 0) return '';
  const max = capacity(maxWidth);
  let s = String(text || '');
  if (s.length > max * 2) s = `${s.slice(0, max)}${s.slice(-max)}`;
  return remember(`m|${ctx.font}|${Math.round(maxWidth)}|${s}`, () => {
    if (ctx.measureText(s).width <= maxWidth) return s;
    let low = 0;
    let high = s.length - 1;
    const cut = (keep) => `${s.slice(0, Math.ceil(keep / 2))}…${s.slice(s.length - Math.floor(keep / 2))}`;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (ctx.measureText(cut(mid)).width <= maxWidth) low = mid;
      else high = mid - 1;
    }
    return low > 3 ? cut(low) : cutEnd(ctx, s, maxWidth);
  });
}

/** Text in up to `maxLines` lines; only the last one is cut. */
export function wrapText(ctx, text, maxWidth, maxLines) {
  if (maxWidth <= 0 || maxLines <= 0) return [];
  const max = capacity(maxWidth) * maxLines;
  const source = String(text || '').slice(0, max).replace(/\s+/g, ' ').trim();
  return remember(`w|${ctx.font}|${Math.round(maxWidth)}|${maxLines}|${source}`, () => {
    let rest = source;
    const lines = [];
    while (rest && lines.length < maxLines) {
      if (lines.length === maxLines - 1 || ctx.measureText(rest.slice(0, capacity(maxWidth))).width <= maxWidth) {
        lines.push(cutEnd(ctx, rest.slice(0, capacity(maxWidth)), maxWidth));
        break;
      }
      let end = Math.max(1, prefixLength(ctx, rest.slice(0, capacity(maxWidth)), maxWidth, ''));
      // Break after a space or a separator of paths and names, unless that leaves the line half empty.
      const soft = rest.slice(0, end).search(/[\s/\\_.-](?=[^\s/\\_.-]*$)/);
      if (soft > end * 0.5) end = soft + 1;
      lines.push(rest.slice(0, end).trimEnd());
      rest = rest.slice(end).trimStart();
    }
    return lines;
  });
}

/**
 * What a view asks of the next frame: nothing while it is still, one a second for a running clock,
 * and every screen refresh while anything moves on it.
 */
export const FPS = { idle: 0, tick: 1, live: 60 };
/** Screens far above 60 Hz would multiply the work for no visible gain. */
const MIN_FRAME_MS = 12;

const registeredLoops = new Set();
let visibilityWired = false;

function wireVisibilityPause() {
  if (visibilityWired || typeof document === 'undefined') return;
  visibilityWired = true;
  const sync = () => {
    const hidden = Boolean(document.hidden);
    document.documentElement?.classList.toggle('is-doc-hidden', hidden);
    if (hidden) {
      for (const loop of registeredLoops) loop._pause();
    } else {
      for (const loop of registeredLoops) loop.start();
    }
  };
  document.addEventListener('visibilitychange', sync);
  sync();
}

/**
 * Animation loop of a view. `draw` returns the frame rate it needs next; `start` draws at once.
 * Automatically pauses while `document.hidden` and resumes when the window becomes visible again.
 * With reduced motion each `start` draws one frame.
 */
export function createLoop(draw, isVisible) {
  wireVisibilityPause();
  const still = prefersReducedMotion();
  let raf = null;
  let timer = null;
  let last = 0;
  const request = () => {
    timer = null;
    raf = requestAnimationFrame(tick);
  };
  function tick(now) {
    raf = null;
    if (document.hidden || !isVisible()) return;
    if (last && now - last < MIN_FRAME_MS) {
      request();
      return;
    }
    const dt = last ? Math.min(0.1, Math.max(0.001, (now - last) / 1000)) : 0.016;
    last = now;
    const wanted = draw(now, dt) ?? FPS.live;
    if (still || !wanted) {
      last = 0;
      return;
    }
    if (wanted >= FPS.live) request();
    else timer = setTimeout(request, 1000 / wanted);
  }
  const handle = {
    start() {
      if (raf || document.hidden || !isVisible()) return;
      if (timer) clearTimeout(timer);
      request();
    },
    _pause() {
      if (raf) cancelAnimationFrame(raf);
      if (timer) clearTimeout(timer);
      raf = null;
      timer = null;
      last = 0;
    },
    stop() {
      handle._pause();
    },
  };
  registeredLoops.add(handle);
  return handle;
}

/** Numbers that glide to their new value: boxes, bars and tiles move instead of jumping. */
export class Tween {
  constructor(speed = 14) {
    this.speed = speed;
    this.moving = false;
    this.items = new Map();
    this.seen = new Set();
    this.still = prefersReducedMotion();
    this.k = 1;
  }

  begin(dt) {
    this.k = this.still ? 1 : dampFactor(this.speed, dt);
    this.seen.clear();
    this.moving = false;
  }

  to(key, target, from) {
    let cur = this.items.get(key);
    if (!cur) {
      cur = { ...(this.still ? target : from || target) };
      this.items.set(key, cur);
    }
    for (const [name, value] of Object.entries(target)) {
      const prev = cur[name] ?? value;
      const near = Math.abs(value - prev) < (Math.abs(value) > 4 ? 0.5 : 0.02);
      cur[name] = near ? value : prev + (value - prev) * this.k;
      if (!near) this.moving = true;
    }
    this.seen.add(key);
    return cur;
  }

  end() {
    for (const key of this.items.keys()) if (!this.seen.has(key)) this.items.delete(key);
  }
}

/** Remembers what changed, so a view can light it up for a moment. */
export class Flash {
  constructor(duration = 700) {
    this.duration = duration;
    this.items = new Map();
    this.primed = false;
    this.still = prefersReducedMotion();
  }

  /** `entries` are `[id, signature]`. The first call only records what is already there. */
  update(entries) {
    const now = performance.now();
    const next = new Map();
    for (const [id, sig] of entries) {
      const old = this.items.get(id);
      const changed = this.primed && old?.sig !== sig;
      next.set(id, { sig, at: changed ? now : old?.at || 0 });
    }
    this.items = next;
    if (next.size) this.primed = true;
  }

  /** Whether any highlight is still playing. */
  active(now) {
    if (this.still) return false;
    for (const { at } of this.items.values()) if (at && now - at < this.duration) return true;
    return false;
  }

  /** Progress 0..1 of the highlight of `id`, or null when there is none. */
  age(id, now) {
    const at = this.items.get(id)?.at;
    if (!at || this.still) return null;
    const t = (now - at) / this.duration;
    return t >= 0 && t < 1 ? t : null;
  }
}

/** After this long, what a card shows is not news (another period or filter brought it). */
const FRESH_MS = 15_000;

/** Beats of the cards: only for a new action, a call that starts or a new collision, never for a refresh. */
export class ActivityPulse extends Flash {
  constructor() {
    super(1500);
    this.known = new Map();
  }

  updateNodes(nodes) {
    const known = new Map();
    this.update(nodes.map((n) => {
      const old = this.known.get(n.id);
      const news = !old || n.eventCount > old.count || (n.running && !old.running) || (n.collision && !old.collision);
      const beat = (old?.beat || 0) + (news && Date.now() - n.lastActivityMs < FRESH_MS ? 1 : 0);
      known.set(n.id, { count: n.eventCount, running: n.running, collision: n.collision, beat });
      return [n.id, beat];
    }));
    this.known = known;
  }

  /** A card without a beat yet has nothing to play, even when it is new on screen. */
  age(id, now) {
    return this.known.get(id)?.beat ? super.age(id, now) : null;
  }
}

/** Two beats, the second one softer. */
export function drawBeat(ctx, x, y, w, h, r, color, t) {
  const second = t >= 0.5;
  ctx.save();
  if (second) ctx.globalAlpha *= 0.55;
  drawRipple(ctx, x, y, w, h, r, color, second ? t * 2 - 1 : t * 2);
  ctx.restore();
}

/** Ring that grows out of a card that just changed. */
export function drawRipple(ctx, x, y, w, h, r, color, t) {
  const grow = 2 + t * 14;
  ctx.save();
  ctx.globalAlpha *= (1 - t) * 0.85;
  roundRectPath(ctx, x - grow, y - grow, w + grow * 2, h + grow * 2, r + grow);
  ctx.strokeStyle = color;
  ctx.lineWidth = 1 + (1 - t) * 2;
  ctx.stroke();
  ctx.restore();
}

export function truncate(str, max) {
  const s = String(str || '');
  return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1))}…`;
}

export function baseName(p) {
  const s = String(p || '');
  const parts = s.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || s;
}

export function dirName(p) {
  const s = String(p || '').replace(/\\/g, '/');
  const idx = s.lastIndexOf('/');
  if (idx <= 0) return tr('common.rootDir');
  const parts = s.slice(0, idx).split('/').filter(Boolean);
  return parts.slice(-2).join('/') || tr('common.rootDir');
}

export function roundRectPath(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

export function evalBezier(x0, y0, x1, y1, x2, y2, x3, y3, t) {
  const u = 1 - t;
  return {
    x: u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3,
    y: u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3,
  };
}

/** Frame-rate independent exponential smoothing factor. */
export function dampFactor(speed, dtSec) {
  return 1 - Math.exp(-speed * Math.min(0.1, Math.max(0.001, dtSec)));
}

/**
 * AnimatedNodePool — eliminates blinking & teleporting on live updates.
 * Tracks entering (fade 0->1), moving (smooth exponential lerp), and exiting (fade 1->0)
 * entities with deterministic ordering.
 */
export class AnimatedNodePool {
  constructor({ posSpeed = 10, fadeSpeed = 8 } = {}) {
    this.posSpeed = posSpeed;
    this.fadeSpeed = fadeSpeed;
    this.items = new Map();
  }

  /**
   * Reconcile target layout map: `targets` is Map<id, { x, y, z?, data, ... }>
   */
  sync(targets, instant = false) {
    const present = new Set();
    for (const [id, t] of targets.entries()) {
      present.add(id);
      const cur = this.items.get(id);
      if (!cur) {
        this.items.set(id, {
          id,
          x: t.x,
          y: t.y,
          z: t.z ?? 0,
          tx: t.x,
          ty: t.y,
          tz: t.z ?? 0,
          opacity: instant ? 1 : 0.01,
          targetOpacity: 1,
          scale: instant ? 1 : 0.86,
          targetScale: 1,
          exiting: false,
          data: t.data,
          meta: t.meta || null,
        });
      } else {
        cur.tx = t.x;
        cur.ty = t.y;
        cur.tz = t.z ?? 0;
        cur.targetOpacity = 1;
        cur.targetScale = 1;
        cur.exiting = false;
        cur.data = t.data;
        cur.meta = t.meta || null;
        if (instant) {
          cur.x = cur.tx;
          cur.y = cur.ty;
          cur.z = cur.tz;
          cur.opacity = 1;
          cur.scale = 1;
        }
      }
    }

    for (const [id, cur] of this.items.entries()) {
      if (!present.has(id)) {
        if (instant) {
          this.items.delete(id);
        } else {
          cur.exiting = true;
          cur.targetOpacity = 0;
          cur.targetScale = 0.88;
        }
      }
    }
  }

  step(dtSec, reducedMotion = false) {
    const kp = reducedMotion ? 1 : dampFactor(this.posSpeed, dtSec);
    const kf = reducedMotion ? 1 : dampFactor(this.fadeSpeed, dtSec);
    let moving = false;

    for (const [id, item] of this.items.entries()) {
      const dx = item.tx - item.x;
      const dy = item.ty - item.y;
      const dz = item.tz - item.z;
      const dop = item.targetOpacity - item.opacity;
      const dsc = item.targetScale - item.scale;

      if (Math.abs(dx) > 0.15 || Math.abs(dy) > 0.15 || Math.abs(dz) > 0.15) {
        item.x += dx * kp;
        item.y += dy * kp;
        item.z += dz * kp;
        moving = true;
      } else {
        item.x = item.tx;
        item.y = item.ty;
        item.z = item.tz;
      }

      if (Math.abs(dop) > 0.006 || Math.abs(dsc) > 0.004) {
        item.opacity += dop * kf;
        item.scale += dsc * kf;
        moving = true;
      } else {
        item.opacity = item.targetOpacity;
        item.scale = item.targetScale;
      }

      if (item.exiting && item.opacity <= 0.02) {
        this.items.delete(id);
      }
    }
    return moving;
  }

  get(id) {
    return this.items.get(id);
  }

  values() {
    return this.items.values();
  }

  get size() {
    return this.items.size;
  }
}

/**
 * Whether a view frames everything by itself. It stops while the user looks at something else:
 * after moving or zooming ('user') until the frame button, and after focusing a node ('focus')
 * until the selection is cleared or the node leaves.
 */
export class AutoFrame {
  constructor(canvas) {
    this.canvas = canvas;
    this.hold = null;
  }

  get on() {
    return this.hold === null;
  }

  set(hold) {
    if (hold === this.hold) return;
    this.hold = hold;
    this.canvas.dispatchEvent(new CustomEvent('radar-autoframe', { bubbles: true, detail: { on: this.on } }));
  }
}

/** Part of a canvas that the floating panels leave in sight, with its centre. */
export function freeArea(rect, inset = {}) {
  const left = inset.left || 0;
  const width = Math.max(0, rect.width - left - (inset.right || 0));
  const top = inset.top || 0;
  const height = Math.max(0, rect.height - top - (inset.bottom || 0));
  return { left, top, width, height, cx: left + width / 2, cy: top + height / 2 };
}

/** The inset as whole numbers, or null when it is the one already in use. */
export function changedInset(now, inset = {}) {
  const next = { left: inset.left || 0, right: inset.right || 0, bottom: inset.bottom || 0, top: inset.top || 0 };
  return next.left === now.left && next.right === now.right && next.bottom === now.bottom && next.top === (now.top || 0) ? null : next;
}

/** Smoothly interpolated 2D camera (pan + zoom). */
export class SmoothCamera {
  constructor() {
    this.x = 0;
    this.y = 0;
    this.zoom = 1;
    this.tx = 0;
    this.ty = 0;
    this.tzoom = 1;
  }

  setImmediate(x, y, zoom) {
    this.x = this.tx = x;
    this.y = this.ty = y;
    this.zoom = this.tzoom = zoom;
  }

  setTarget(x, y, zoom) {
    this.tx = x;
    this.ty = y;
    this.tzoom = zoom;
  }

  step(dtSec, reducedMotion = false) {
    const k = reducedMotion ? 1 : dampFactor(11, dtSec);
    if (
      Math.abs(this.tx - this.x) > 0.2 ||
      Math.abs(this.ty - this.y) > 0.2 ||
      Math.abs(this.tzoom - this.zoom) > 0.002
    ) {
      this.x += (this.tx - this.x) * k;
      this.y += (this.ty - this.y) * k;
      this.zoom += (this.tzoom - this.zoom) * k;
      return true;
    }
    this.x = this.tx;
    this.y = this.ty;
    this.zoom = this.tzoom;
    return false;
  }
}

/** Deterministic comparator for stable node ordering (prevents list jumping). */
export function sortNodesStable(list) {
  return [...list].sort((a, b) => {
    if (Boolean(b.collision) !== Boolean(a.collision)) return b.collision ? 1 : -1;
    if (Boolean(b.active) !== Boolean(a.active)) return b.active ? 1 : -1;
    return String(a.id).localeCompare(String(b.id));
  });
}

/** Lightweight 3D rotation & perspective projection (zero-dependency 3D engine). */
export function rotate3D(x, y, z, yaw, pitch) {
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const x1 = x * cy - z * sy;
  const z1 = x * sy + z * cy;

  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  const y2 = y * cp - z1 * sp;
  const z2 = y * sp + z1 * cp;

  return { x: x1, y: y2, z: z2 };
}

export function project3D(x, y, z, cx, cy, fov = 720, camDist = 820) {
  const depth = camDist + z;
  if (depth < 80) return null;
  const scale = fov / depth;
  return {
    sx: cx + x * scale,
    sy: cy + y * scale,
    scale,
    depth,
  };
}

/** Card of the canvas views: soft shadow, a little depth and a colored edge that says what it is. */
export function paintCard(ctx, x, y, w, h, r, pal, { accent, border, lineWidth = 1, tint = 0 }) {
  roundRectPath(ctx, x, y + 3, w, h, r);
  ctx.fillStyle = pal.isLight ? 'rgba(30, 41, 79, 0.1)' : 'rgba(0, 0, 0, 0.34)';
  ctx.fill();
  roundRectPath(ctx, x, y, w, h, r);
  const fill = ctx.createLinearGradient(0, y, 0, y + h);
  fill.addColorStop(0, pal.surfaceRaised);
  fill.addColorStop(1, pal.surface);
  ctx.fillStyle = fill;
  ctx.fill();
  if (tint) {
    ctx.fillStyle = hexToRgba(accent, tint);
    ctx.fill();
  }
  ctx.save();
  ctx.clip();
  ctx.fillStyle = accent;
  ctx.fillRect(x, y, 3.5, h);
  ctx.restore();
  roundRectPath(ctx, x, y, w, h, r);
  ctx.strokeStyle = border;
  ctx.lineWidth = lineWidth;
  ctx.stroke();
}
