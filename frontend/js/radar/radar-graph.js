/**
 * Vista 1: Grafo Neural — Smooth 60 FPS Animated Synaptic Topology (Canvas 2D).
 * Layered functional topology: Workspaces -> Agent Sessions -> Touched Files & Commands.
 * Eliminates flicker via AnimatedNodePool (position lerp + enter/exit fade),
 * deterministic ordering, SmoothCamera, and visual synaptic weight encoding.
 */
import { modelLabel } from '../format.js';
import {
  AnimatedNodePool,
  AutoFrame,
  FPS,
  createLoop,
  paintCard,
  SmoothCamera,
  ActivityPulse,
  canvasSize,
  changedInset,
  drawBeat,
  edgeColor,
  evalBezier,
  fitCanvas,
  fitMiddle,
  fitText,
  freeArea,
  hexToRgba,
  phaseColor,
  readRadarPalette,
  releaseCanvas,
  roundRectPath,
  sortNodesStable,
} from './radar-anim.js';
import { hasLogo, onLogoReady } from '../brand-logos.js';
import { agentOf, drawMascot } from './status/mascot-canvas.js';
import { onLocaleChange, t, tPhase, tPlural } from '../i18n.js';
import { mediaKindFor } from '../media-viewer.js';
import { drawIcon, eventAction, isImagePath, nodeAction, nodeOps, phaseIcon, toneColor } from './radar-icons.js';
import { drawMediaThumb, getMediaThumbDataUrl, onMediaThumbReady } from './radar-media-thumbs.js';
import { actionNow, ago, nodeName, shortCommand } from './radar-model.js';

// `light` keeps the same hue with enough contrast on the light theme.
const PROVIDER_META = {
  claude: { color: '#fb923c', light: '#b45309', emblem: 'CL', label: 'Claude Code' },
  codex: { color: '#34d399', light: '#047857', emblem: 'CX', label: 'Codex' },
  antigravity: { color: '#38bdf8', light: '#0369a1', emblem: 'AG', label: 'Antigravity' },
  gemini_cli: { color: '#38bdf8', light: '#0369a1', emblem: 'GM', label: 'Gemini CLI' },
  copilot: { color: '#60a5fa', light: '#1d4ed8', emblem: 'CP', label: 'Copilot' },
  cursor: { color: '#f472b6', light: '#be185d', emblem: 'CR', label: 'Cursor' },
  opencode: { color: '#c084fc', light: '#7c3aed', emblem: 'OC', label: 'OpenCode' },
  orchestrator: { color: '#a855f7', light: '#7e22ce', emblem: 'OR', label: 'AsteroIDE' },
};

export function providerMeta(provider) {
  const meta = PROVIDER_META[provider] || { color: '#60a5fa', light: '#1d4ed8', emblem: 'AI', label: String(provider || t('common.agent')) };
  const isLight = document.documentElement.dataset.theme === 'light';
  return { color: isLight ? meta.light : meta.color, tones: { dark: meta.color, light: meta.light }, emblem: meta.emblem, label: meta.label };
}

export function phaseLabel(phase) {
  return tPhase(phase || 'idle', t('phase.idle'));
}

export function originLabel(origin) {
  if (origin === 'subagent') return t('graph.kind.subagent');
  return origin === 'cli' ? 'CLI' : '';
}

export function elapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}

/** Sizes of the cards. */
const WS_W = 200;
const WS_H = 58;
const SESSION_W = 292;
const SESSION_H = 92;
/** Room that the plan of an agent adds under what it does now: its step and its bar. */
const PLAN_H = 36;
const LEAF_W = 284;
const LEAF_ICON_X = 24;
/** Same shape as the stored picture, so nothing looks squeezed. */
const THUMB_W = 54;
const THUMB_X = 7;
const LEAF_H = 48;
/** Size and corner of the card of a node. What is drawn around a card asks here, so it always fits it. */
export function cardBox({ kind, plan }) {
  if (kind === 'workspace' || kind === 'worktree') return { w: WS_W, h: WS_H, r: 12 };
  if (kind === 'session' || kind === 'subagent') return { w: SESSION_W, h: SESSION_H + (plan ? PLAN_H : 0), r: 14 };
  return { w: LEAF_W, h: LEAF_H, r: 11 };
}
/** How much higher the titles of the columns go to clear a card taller than the usual one. */
const headerLift = (node) => Math.max(0, (cardBox(node).h - SESSION_H) / 2);

/** Step to show for a plan: the one in progress, else the next one; none when all are done. */
export function planStep(plan) {
  return plan.steps.find((s) => s.state === 'in_progress') || plan.steps.find((s) => s.state === 'pending') || null;
}

/** Pieces of the bar of a plan inside `width`: one per step, closer together when there are many. */
export function planPieces(plan, width) {
  const n = plan.steps.length;
  const gap = n > 20 ? 1 : 3;
  const w = (width - gap * (n - 1)) / n;
  return plan.steps.map((s, i) => ({ x: i * (w + gap), w, state: s.state }));
}

/** Box of a video or a sound, which have no picture. */
const MEDIA_BOX = 34;
const MEDIA_BOX_X = 8;
const LEAF_STEP = 58;
/** Columns of the graph, from the centre of the project card. */
const COL_SESS = 380;
const COL_LEAF = 850;
const ROW_GAP = 24;

/** Centre of what a leaf card shows on its left, where its spinner also turns. */
export function leafMarkX(mediaKind, hasThumb) {
  if (mediaKind === 'image' && hasThumb) return THUMB_X + THUMB_W / 2;
  if (mediaKind === 'video' || mediaKind === 'audio') return MEDIA_BOX_X + MEDIA_BOX / 2;
  return LEAF_ICON_X;
}

const UI_FONT = '"Segoe UI", system-ui, sans-serif';
const MONO_FONT = '"JetBrains Mono", Consolas, monospace';

/** Room for the buttons of the canvas above and the legend below. */
const FRAME_TOP = 96;
const FRAME_BOTTOM = 60;

export class RadarGraphCanvas {
  constructor(canvas, { onSelectNode, onHoverNode, framePadding } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSelectNode = onSelectNode;
    this.onHoverNode = onHoverNode;
    this.padTop = framePadding?.top ?? FRAME_TOP;
    this.padBottom = framePadding?.bottom ?? FRAME_BOTTOM;
    this.padSide = framePadding?.side ?? 48;

    this.nodes = [];
    this.edges = [];
    this.sessions = new Map();
    this.delegated = new Map();
    this.mutated = new Set();
    this.pool = new AnimatedNodePool({ posSpeed: 9.5, fadeSpeed: 7.5 });
    this.cam = new SmoothCamera();
    this.frame = new AutoFrame(canvas);
    // Room taken by the floating left chat and right contextual drawer.
    this.inset = { left: 0, right: 0, bottom: 0 };
    this.targets = new Map();
    this.arrangement = { rows: 8, columns: 1 };
    this.columnX = [0];
    this.selectedId = null;
    this.hoveredId = null;
    this.hasInitialLayout = false;

    this.dragging = false;
    this.dragMoved = false;
    this.dragStart = { x: 0, y: 0 };
    this.camStart = { x: 0, y: 0 };

    this.visible = false;
    // The still part is painted apart in two layers (edges under motion, cards over motion).
    this.scene = document.createElement('canvas');
    this.sceneCtx = this.scene.getContext('2d');
    this.cardsScene = document.createElement('canvas');
    this.cardsCtx = this.cardsScene.getContext('2d');
    this.edgesKey = '';
    this.cardsKey = '';
    this.layoutCacheKey = '';
    this.version = 0;
    this.loop = createLoop((now, dt) => this.frameStep(now, dt), () => this.visible);
    this.reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches || false;
    this.ops = new Map();
    this.latest = new Map();
    this.flash = new ActivityPulse();

    this.bindEvents();
    this.resize();
    onLogoReady(() => {
      this.version += 1;
      this.loop.start();
    });
    onMediaThumbReady(() => {
      this.version += 1;
      this.loop.start();
    });
    onLocaleChange(() => {
      this.version += 1;
      this.loop.start();
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && this.visible) {
        this.edgesKey = '';
        this.cardsKey = '';
        this.version += 1;
        this.loop.start();
      }
    });
    this.canvas.addEventListener('contextrestored', () => {
      this.edgesKey = '';
      this.cardsKey = '';
      this.version += 1;
      this.loop.start();
    });
  }

  bindEvents() {
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.canvas.parentElement || this.canvas);

    this.canvas.addEventListener('pointerdown', (e) => {
      this.dragging = true;
      this.dragMoved = false;
      this.dragStart = { x: e.clientX, y: e.clientY };
      this.camStart = { x: this.cam.tx, y: this.cam.ty };
      this.canvas.classList.add('dragging');
      this.canvas.setPointerCapture(e.pointerId);
    });

    this.canvas.addEventListener('pointermove', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      if (this.dragging) {
        const dx = e.clientX - this.dragStart.x;
        const dy = e.clientY - this.dragStart.y;
        if (Math.hypot(dx, dy) > 4) this.dragMoved = true;
        if (!this.dragMoved) return;
        this.frame.set('user');
        this.cam.setImmediate(this.camStart.x + dx, this.camStart.y + dy, this.cam.zoom);
        this.loop.start();
        return;
      }

      const hit = this.hitTest(sx, sy);
      const nextHover = hit ? hit.id : null;
      if (nextHover !== this.hoveredId) {
        this.hoveredId = nextHover;
        this.canvas.style.cursor = hit ? 'pointer' : 'grab';
        this.loop.start();
      }
      this.onHoverNode?.(hit, sx, sy);
    });

    this.canvas.addEventListener('pointerup', (e) => {
      this.dragging = false;
      this.canvas.classList.remove('dragging');
      if (!this.dragMoved) {
        const rect = this.canvas.getBoundingClientRect();
        const hit = this.hitTest(e.clientX - rect.left, e.clientY - rect.top);
        if (hit) this.selectedId = hit.id;
        else this.clearSelection();
        this.onSelectNode?.(hit || null);
        this.loop.start();
      }
    });

    this.canvas.addEventListener('pointercancel', () => {
      this.dragging = false;
      this.canvas.classList.remove('dragging');
    });

    this.canvas.addEventListener('pointerleave', () => {
      if (!this.dragging) {
        this.hoveredId = null;
        this.onHoverNode?.(null, 0, 0);
        this.loop.start();
      }
    });

    this.canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      const rect = this.canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      this.zoomAround(mx, my, factor);
    }, { passive: false });
  }

  zoomAround(screenX, screenY, factor) {
    const prevZoom = this.cam.tzoom;
    this.frame.set('user');
    const nextZoom = Math.min(2.6, Math.max(0.05, prevZoom * factor));
    const wx = (screenX - this.cam.tx) / prevZoom;
    const wy = (screenY - this.cam.ty) / prevZoom;
    this.cam.setTarget(screenX - wx * nextZoom, screenY - wy * nextZoom, nextZoom);
    this.loop.start();
  }

  zoomBy(factor) {
    const free = freeArea(canvasSize(this.canvas), this.inset);
    this.zoomAround(free.cx, free.cy, factor);
  }

  /** Rectangle that holds every card, with its real size and the column headers. */
  boundsOf(targets) {
    const box = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
    for (const { x, y, data } of targets.values()) {
      const margin = data.kind === 'session' || data.kind === 'subagent' ? 16 : 0;
      const card = cardBox(data);
      const [w, h] = [card.w + margin, card.h + margin];
      box.minX = Math.min(box.minX, x - w / 2);
      box.maxX = Math.max(box.maxX, x + w / 2);
      box.minY = Math.min(box.minY, y - Math.max(h / 2, 78 + headerLift(data)));
      box.maxY = Math.max(box.maxY, y + h / 2);
    }
    return box;
  }

  /** Largest zoom that shows the whole rectangle, leaving the bottom controls clear. */
  frameFor(targets) {
    const rect = canvasSize(this.canvas);
    if (!rect.width || !rect.height || !targets.size) return null;
    const box = this.boundsOf(targets);
    const left = this.inset.left || 0;
    const right = this.inset.right || 0;
    const bottom = this.inset.bottom || 0;
    const width = Math.max(80, rect.width - this.padSide - left - right);
    const top = this.inset.top ? Math.max(this.padTop, this.inset.top + 24) : this.padTop;
    const height = Math.max(60, rect.height - top - this.padBottom - bottom);
    const zoom = Math.min(1.12, width / (box.maxX - box.minX), height / (box.maxY - box.minY));
    return {
      zoom,
      x: left + (rect.width - left - right) / 2 - ((box.minX + box.maxX) / 2) * zoom,
      y: top + height / 2 - ((box.minY + box.maxY) / 2) * zoom,
    };
  }

  fitToView(immediate = false) {
    this.frame.set(null);
    const view = this.frameFor(this.targets);
    if (!view) return;
    if (immediate || this.reducedMotion) this.cam.setImmediate(view.x, view.y, view.zoom);
    else this.cam.setTarget(view.x, view.y, view.zoom);
    this.loop.start();
  }

  clearSelection() {
    this.selectedId = null;
    if (this.frame.hold === 'focus') this.fitToView();
    this.loop.start();
  }

  focusNode(nodeId) {
    const item = this.pool.get(nodeId);
    if (!item) return;
    const free = freeArea(canvasSize(this.canvas), this.inset);
    this.selectedId = nodeId;
    this.frame.set('focus');
    const z = Math.max(this.cam.tzoom, 1.0);
    this.cam.setTarget(free.cx - item.tx * z, free.cy - item.ty * z, z);
    this.loop.start();
  }

  resize() {
    if (!fitCanvas(this.canvas, this.ctx)) return;
    this.relayout?.();
    this.draw(performance.now());
  }

  setVisible(isVisible) {
    this.visible = isVisible;
    if (isVisible) {
      this.resize();
      this.loop.start();
    } else {
      this.loop.stop();
      this.edgesKey = '';
      this.cardsKey = '';
      releaseCanvas(this.canvas);
      releaseCanvas(this.scene);
      releaseCanvas(this.cardsScene);
    }
  }

  /** Advances the motion, paints the frame and says how soon the next one is needed. */
  frameStep(now, dt) {
    const poolMoving = this.pool.step(dt, this.reducedMotion);
    const camMoving = this.cam.step(dt, this.reducedMotion);
    if (poolMoving) this.version += 1;
    this.draw(now);
    const moving = this.dragging || poolMoving || camMoving || this.flash.active(now);
    return moving || this.alive ? FPS.live : FPS.idle;
  }

  setData(snapshot, autoFit = false) {
    this.nodes = snapshot?.nodes || [];
    this.edges = snapshot?.edges || [];
    this.sessions = new Map((snapshot?.sessions || []).map((x) => [`sess:${x.id}`, x]));
    this.mutated = new Set(this.edges.filter((e) => ['edit', 'write', 'delete'].includes(e.kind)).map((e) => e.target));
    this.delegated = new Map(this.edges.filter((e) => e.kind === 'delegates').map((e) => [e.target, e.source]));
    this.ops = nodeOps(this.edges);
    // Latest call of each agent, a running one first: its icon says what the agent is doing.
    this.latest = new Map();
    for (const ev of snapshot?.recentEvents || []) {
      if (ev.kind === 'phase_changed') continue;
      const known = this.latest.get(ev.sessionId);
      if (!known || (!known.endedAtMs && known.status !== 'running' && ev.status === 'running')) this.latest.set(ev.sessionId, ev);
    }
    this.flash.updateNodes(this.nodes);
    const targets = this.bestLayout();
    this.targets = targets;
    const isFirst = !this.hasInitialLayout && targets.size > 0;
    this.pool.sync(targets, isFirst || this.reducedMotion);
    if (targets.size > 0) this.hasInitialLayout = true;
    if (this.frame.hold === 'focus' && !targets.has(this.selectedId)) this.frame.set(null);
    if (autoFit || isFirst || (this.frame.on && !this.dragging)) this.fitToView(isFirst);
    // Whether anything keeps moving between updates: otherwise the view stays still.
    this.running = this.nodes.some((n) => n.running);
    this.alive = this.running
      || this.nodes.some((n) => n.active && (n.kind === 'session' || n.kind === 'subagent'))
      || this.edges.some((e) => e.active);
    this.version += 1;
    this.loop.start();
  }

  setInset(inset) {
    const next = changedInset(this.inset, inset);
    if (!next) return;
    this.inset = next;
    this.relayout();
  }

  /** The window changed: arrange and frame again, unless the user is looking at something. */
  relayout() {
    if (!this.nodes.length || !this.frame.on) return;
    this.targets = this.bestLayout();
    this.pool.sync(this.targets, this.reducedMotion);
    this.fitToView();
  }

  /**
   * Pre-partition and sort nodes once, then evaluate `(columns, rows)` candidates without
   * repeating O(N log N + W*E) filtering 31 times. Memoized by topology + viewport + inset.
   */
  bestLayout() {
    const rect = canvasSize(this.canvas);
    const topoKey = [
      rect.width,
      rect.height,
      Math.round(this.inset.left || 0),
      Math.round(this.inset.right || 0),
      Math.round(this.inset.bottom || 0),
      Math.round(this.inset.top || 0),
      this.nodes.map((n) => `${n.id}:${n.kind}:${n.workspacePath || ''}:${n.plan ? 1 : 0}`).join(','),
      this.edges.map((e) => `${e.source}>${e.target}:${e.kind}`).join(','),
    ].join('|');
    if (topoKey === this.layoutCacheKey && this.targets.size === this.nodes.length) {
      const byId = new Map(this.nodes.map((n) => [n.id, n]));
      for (const [id, entry] of this.targets.entries()) {
        const fresh = byId.get(id);
        if (fresh) entry.data = fresh;
      }
      return this.targets;
    }

    const prep = this.prepareLayoutData();
    const now = this.arrangement;
    const current = this.computeLayout(now, prep);
    const currentX = this.columnX;
    let best = { targets: current, columnX: currentX, zoom: (this.frameFor(current)?.zoom ?? 0) * 1.15 };
    for (const columns of [1, 2, 3, 4, 6]) {
      for (const rows of [2, 3, 5, 8, 12, 18]) {
        const targets = this.computeLayout({ rows, columns }, prep);
        const zoom = this.frameFor(targets)?.zoom ?? 0;
        if (zoom > best.zoom) {
          best = { targets, columnX: this.columnX, zoom };
          this.arrangement = { rows, columns };
        }
      }
    }
    this.columnX = best.columnX;
    this.layoutCacheKey = topoKey;
    return best.targets;
  }

  prepareLayoutData() {
    const workspaces = sortNodesStable(this.nodes.filter((n) => n.kind === 'workspace'));
    const worktrees = sortNodesStable(this.nodes.filter((n) => n.kind === 'worktree'));
    const sessions = sortNodesStable(this.nodes.filter((n) => n.kind === 'session' || n.kind === 'subagent'));
    const leaves = sortNodesStable(this.nodes.filter((n) => !['workspace', 'worktree', 'session', 'subagent'].includes(n.kind)));
    const wtShift = worktrees.length > 0 ? 235 : 0;

    const wtParentByTarget = new Map();
    const belongsByTarget = new Map();
    const leafIds = new Set(leaves.map((leaf) => leaf.id));
    const owner = new Map();
    for (const e of this.edges) {
      if (e.kind === 'worktree_of') {
        if (!wtParentByTarget.has(e.target)) wtParentByTarget.set(e.target, e.source);
      } else if (e.kind === 'belongs_to') {
        if (!belongsByTarget.has(e.target)) belongsByTarget.set(e.target, e.source);
      } else if (leafIds.has(e.target)) {
        const known = owner.get(e.target);
        if (!known || e.source < known) owner.set(e.target, e.source);
      }
    }

    const wtByWs = new Map();
    for (const wt of worktrees) {
      const wsId = wtParentByTarget.get(wt.id) || workspaces[0]?.id;
      if (wsId) {
        if (!wtByWs.has(wsId)) wtByWs.set(wsId, []);
        wtByWs.get(wsId).push(wt);
      }
    }

    const wsIdByNorm = new Map(workspaces.map((w) => [String(w.workspacePath || '').replaceAll('\\', '/').toLowerCase(), w.id]));
    const sessionsByWs = new Map();
    for (const s of sessions) {
      const normWs = String(s.workspacePath || '').replaceAll('\\', '/').toLowerCase();
      const wsKey = wsIdByNorm.get(normWs) || belongsByTarget.get(s.id) || workspaces[0]?.id || `ws:${normWs}`;
      if (!sessionsByWs.has(wsKey)) sessionsByWs.set(wsKey, []);
      sessionsByWs.get(wsKey).push(s);
    }
    const orderedByWs = new Map();
    for (const ws of workspaces) {
      orderedByWs.set(ws.id, this.childrenAfterParents(sessionsByWs.get(ws.id) || []));
    }

    const leavesBySess = new Map();
    for (const leaf of leaves) {
      const sess = owner.get(leaf.id);
      if (!leavesBySess.has(sess)) leavesBySess.set(sess, []);
      leavesBySess.get(sess).push(leaf);
    }

    return { workspaces, sessions, wtShift, wtByWs, orderedByWs, leavesBySess };
  }

  /**
   * 6-level causal layout with intelligent collapse when Worktree/Subagent/Batch levels are unused:
   * Col 0: Projects | [Optional Col 0.5: Worktrees] | Col 1: Root Sessions & Subagents | Col 2: Batches, Files, Commands, MCP, Context, Browser
   */
  computeLayout({ rows, columns }, prep = this.prepareLayoutData()) {
    const { workspaces, sessions, wtShift, wtByWs, orderedByWs, leavesBySess } = prep;
    const targets = new Map();

    const rowHeight = (sess) => {
      const count = Math.max(1, leavesBySess.get(sess.id)?.length || 0);
      return Math.max(cardBox(sess).h + 16, Math.min(count, rows) * LEAF_STEP);
    };
    const total = sessions.reduce((sum, sess) => sum + rowHeight(sess) + ROW_GAP, workspaces.length * LEAF_STEP);

    let cursorY = 0;
    let offsetX = 0;
    let right = 0;
    this.columnX = [0];
    this.wtShift = wtShift;
    for (const ws of workspaces) {
      const wsSessions = orderedByWs.get(ws.id) || [];
      if (this.columnX.length < columns && cursorY >= total / columns) {
        offsetX = right + 93 + 90;
        right = offsetX;
        cursorY = 0;
        this.columnX.push(offsetX);
      }
      const wsStartY = cursorY;

      for (const sess of wsSessions) {
        const sessStartY = cursorY;
        const height = rowHeight(sess);
        const subIndent = sess.kind === 'subagent' ? 28 : 0;
        right = Math.max(right, offsetX + COL_SESS + wtShift + subIndent + SESSION_W / 2);
        (leavesBySess.get(sess.id) || []).forEach((leaf, idx) => {
          const x = offsetX + COL_LEAF + wtShift + Math.floor(idx / rows) * (LEAF_W + 24);
          right = Math.max(right, x + LEAF_W / 2);
          targets.set(leaf.id, { x, y: sessStartY + (idx % rows) * LEAF_STEP, data: leaf });
        });
        targets.set(sess.id, { x: offsetX + COL_SESS + wtShift + subIndent, y: sessStartY + (height - LEAF_STEP) / 2, data: sess });
        cursorY += height + ROW_GAP;
      }

      const wsEndY = Math.max(wsStartY + 80, cursorY - ROW_GAP);
      targets.set(ws.id, { x: offsetX, y: (wsStartY + wsEndY) / 2 - 24, data: ws });
      const wts = wtByWs.get(ws.id) || [];
      wts.forEach((wt, idx) => {
        const wy = wsStartY + idx * (WS_H + 18) + 20;
        targets.set(wt.id, { x: offsetX + 235, y: wy, data: wt });
      });
      cursorY = wsEndY + ROW_GAP + LEAF_STEP;
    }

    return targets;
  }

  /** A delegated agent goes right below the one that launched it. */
  childrenAfterParents(sessions) {
    const inColumn = new Set(sessions.map((x) => x.id));
    const out = [];
    const add = (sess) => {
      if (out.includes(sess)) return;
      out.push(sess);
      for (const child of sessions) if (this.delegated.get(child.id) === sess.id) add(child);
    };
    for (const sess of sessions) if (!inColumn.has(this.delegated.get(sess.id))) add(sess);
    for (const sess of sessions) add(sess);
    return out;
  }

  screenToWorld(sx, sy) {
    return {
      x: (sx - this.cam.x) / this.cam.zoom,
      y: (sy - this.cam.y) / this.cam.zoom,
    };
  }

  hitTest(sx, sy) {
    const { x, y } = this.screenToWorld(sx, sy);
    const items = [...this.pool.values()];
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i];
      if (item.exiting || item.opacity < 0.2) continue;
      const n = item.data;
      const { w, h } = cardBox(n);
      if (Math.abs(x - item.x) <= w / 2 && Math.abs(y - item.y) <= h / 2) return n;
    }
    return null;
  }

  connectedNodeIds(focusId) {
    if (!focusId) return null;
    const set = new Set([focusId]);
    for (const e of this.edges) {
      if (e.source === focusId) set.add(e.target);
      if (e.target === focusId) set.add(e.source);
    }
    return set;
  }

  draw(now) {
    const ctx = this.ctx;
    const rect = canvasSize(this.canvas);
    if (!rect.width || !rect.height) return;
    const pal = readRadarPalette();
    const { width, height } = this.canvas;

    // Split static edge cache from 1-second card clock cache so running timers don't repaint the grid & Beziers.
    const second = this.running ? Math.floor(Date.now() / 1000) : 0;
    const baseKey = [this.cam.x, this.cam.y, this.cam.zoom, width, height, this.hoveredId, this.selectedId, pal.theme, this.version].join('|');
    const cardsKey = `${baseKey}|${second}`;
    if (baseKey !== this.edgesKey) {
      this.edgesKey = baseKey;
      if (this.scene.width !== width || this.scene.height !== height) {
        this.scene.width = width;
        this.scene.height = height;
      }
      this.paintEdgesScene(this.sceneCtx, rect, pal);
    }
    if (cardsKey !== this.cardsKey) {
      this.cardsKey = cardsKey;
      if (this.cardsScene.width !== width || this.cardsScene.height !== height) {
        this.cardsScene.width = width;
        this.cardsScene.height = height;
      }
      this.paintCardsScene(this.cardsCtx, rect, pal);
    }

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(this.scene, 0, 0);
    ctx.restore();

    if (!this.reducedMotion) this.paintEdgeMotion(ctx, now, pal);

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(this.cardsScene, 0, 0);
    ctx.restore();

    if (!this.reducedMotion) this.paintNodeMotion(ctx, now, pal);
  }

  /** Ends and control points of the curve of an edge, or null when it is not drawn. */
  edgeCurve(edge) {
    const a = this.pool.get(edge.source);
    const b = this.pool.get(edge.target);
    if (!a || !b) return null;
    // The delegation line already says where a delegated agent comes from.
    if (edge.kind === 'belongs_to' && this.pool.get(this.delegated.get(edge.target))) return null;
    const alpha = Math.min(a.opacity, b.opacity);
    if (alpha <= 0.02) return null;
    const isDelegate = edge.kind === 'delegates';
    const isSrcWs = a.data.kind === 'workspace' || a.data.kind === 'worktree';
    const isSrcSess = a.data.kind === 'session' || a.data.kind === 'subagent';
    const isDstWs = b.data.kind === 'workspace' || b.data.kind === 'worktree';
    const isDstSess = b.data.kind === 'session' || b.data.kind === 'subagent';
    const ax = isDelegate
      ? a.x - SESSION_W / 2
      : a.x + (isSrcWs ? WS_W / 2 : isSrcSess ? SESSION_W / 2 : 0);
    const bx = b.x - (isDstWs ? WS_W / 2 : isDstSess ? SESSION_W / 2 : LEAF_W / 2);
    const midX = isDelegate ? Math.min(ax, bx) - 46 : (ax + bx) / 2;
    return { ax, ay: a.y, bx, by: b.y, midX, alpha };
  }

  paintEdgesScene(ctx, rect, pal) {
    const dpr = this.canvas.width / rect.width;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // No fill: the glow of the stage shows behind the graph.
    ctx.clearRect(0, 0, rect.width, rect.height);

    const gridGap = 32 * this.cam.zoom;
    if (gridGap >= 14) {
      ctx.fillStyle = pal.gridDot;
      const ox = ((this.cam.x % gridGap) + gridGap) % gridGap;
      const oy = ((this.cam.y % gridGap) + gridGap) % gridGap;
      for (let gx = ox; gx < rect.width; gx += gridGap) {
        for (let gy = oy; gy < rect.height; gy += gridGap) {
          ctx.fillRect(gx, gy, 1.5, 1.5);
        }
      }
    }

    const focusId = this.hoveredId || this.selectedId;

    ctx.save();
    ctx.translate(this.cam.x, this.cam.y);
    ctx.scale(this.cam.zoom, this.cam.zoom);

    // Column headers in world space so layers are immediately legible
    if (this.pool.size > 0) {
      let topY = Infinity;
      for (const item of this.pool.values()) {
        if (!item.exiting) topY = Math.min(topY, item.y - headerLift(item.data));
      }
      if (Number.isFinite(topY)) {
        const hdrY = topY - 66;
        ctx.save();
        ctx.fillStyle = pal.muted;
        ctx.font = `600 13px ${UI_FONT}`;
        ctx.textAlign = 'center';
        const wtShift = this.wtShift || 0;
        const headers = [
          ['folder', t('graph.kind.workspace'), 0],
          ...(wtShift ? [['layers', t('graph.kind.worktree'), 235]] : []),
          ['bot', t('kpi.agents'), COL_SESS + wtShift],
          ['layers', `${t('graph.kind.file')} · ${t('graph.kind.mcp_server')}`, COL_LEAF + wtShift],
        ];
        for (const x of this.columnX) {
          for (const [name, title, dx] of headers) {
            const half = ctx.measureText(title).width / 2;
            drawIcon(ctx, name, x + dx - half - 4, hdrY - 5, 14, pal.muted);
            ctx.fillText(title, x + dx + 9, hdrY);
          }
        }
        ctx.restore();
      }
    }

    const maxWeight = Math.max(1, ...this.edges.map((e) => e.weight || 1));

    // 1. Weighted Bezier synapses (strictly below cards)
    for (const edge of this.edges) {
      const c = this.edgeCurve(edge);
      if (!c) continue;
      const isFocus = focusId && (edge.source === focusId || edge.target === focusId);
      const dimmed = focusId && !isFocus;
      const color = edgeColor(edge.kind, pal);
      const weightRatio = Math.min(1, (edge.weight || 1) / maxWeight);

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(c.ax, c.ay);
      ctx.bezierCurveTo(c.midX, c.ay, c.midX, c.by, c.bx, c.by);
      ctx.strokeStyle = color;
      const baseAlpha = isFocus ? 0.95 : edge.kind === 'collision' ? 0.88 : edge.active ? 0.62 : 0.3;
      ctx.globalAlpha = c.alpha * (dimmed ? baseAlpha * 0.25 : baseAlpha);
      ctx.lineWidth = edge.kind === 'collision'
        ? 2.8
        : isFocus
          ? 2.6 + weightRatio * 1.4
          : 1.15 + Math.log2((edge.weight || 1) + 1) * 0.65;
      if (edge.kind === 'read' || edge.kind === 'search') ctx.setLineDash([5, 5]);
      else if (edge.kind === 'delete' || edge.kind === 'context_load') ctx.setLineDash([2, 4]);
      else if (edge.kind === 'mcp_call') ctx.setLineDash([8, 3, 2, 3]);
      else if (edge.kind === 'tool_error') ctx.setLineDash([6, 3]);
      ctx.stroke();

      // Weight pill on heavy synapses (weight >= 2)
      if ((edge.weight || 0) >= 2 && !dimmed && edge.kind !== 'belongs_to') {
        const midPt = evalBezier(c.ax, c.ay, c.midX, c.ay, c.midX, c.by, c.bx, c.by, 0.52);
        const label = `×${edge.weight}`;
        ctx.setLineDash([]);
        ctx.font = `700 11px ${MONO_FONT}`;
        const tw = ctx.measureText(label).width + 10;
        ctx.globalAlpha = c.alpha * (isFocus ? 0.96 : 0.82);
        roundRectPath(ctx, midPt.x - tw / 2, midPt.y - 8.5, tw, 17, 8.5);
        ctx.fillStyle = pal.surfaceRaised;
        ctx.fill();
        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.fillStyle = color;
        ctx.textAlign = 'center';
        ctx.fillText(label, midPt.x, midPt.y + 3.5);
      }
      ctx.restore();
    }

    ctx.restore();
  }

  paintCardsScene(ctx, rect, pal) {
    const dpr = this.canvas.width / rect.width;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);

    const focusId = this.hoveredId || this.selectedId;
    const connected = this.connectedNodeIds(focusId);

    ctx.save();
    ctx.translate(this.cam.x, this.cam.y);
    ctx.scale(this.cam.zoom, this.cam.zoom);

    // 2. Cards (always above edges and edge comets)
    for (const item of this.pool.values()) {
      if (item.opacity <= 0.02) continue;
      const node = item.data;
      const isSelected = node.id === this.selectedId;
      const isHovered = node.id === this.hoveredId;
      const dimmed = connected && !connected.has(node.id);

      ctx.save();
      ctx.translate(item.x, item.y);
      ctx.scale(item.scale, item.scale);
      ctx.globalAlpha = item.opacity * (dimmed ? 0.3 : 1);

      if (node.kind === 'workspace' || node.kind === 'worktree') this.drawWorkspaceNode(ctx, node, pal, isSelected, isHovered);
      else if (node.kind === 'session' || node.kind === 'subagent') this.drawSessionNode(ctx, node, pal, isSelected, isHovered);
      else this.drawLeafNode(ctx, node, pal, isSelected, isHovered);
      ctx.restore();
    }

    // 3. Discrete connection ports on card borders
    for (const edge of this.edges) {
      const c = this.edgeCurve(edge);
      if (!c) continue;
      const isFocus = focusId && (edge.source === focusId || edge.target === focusId);
      const dimmed = focusId && !isFocus;
      const color = edgeColor(edge.kind, pal);
      const portAlpha = c.alpha * (dimmed ? 0.2 : isFocus || edge.active || edge.kind === 'collision' ? 0.92 : 0.48);
      const r = isFocus || edge.kind === 'collision' ? 3 : 2.3;

      ctx.save();
      ctx.globalAlpha = portAlpha;
      ctx.fillStyle = color;
      ctx.strokeStyle = pal.surfaceRaised;
      ctx.lineWidth = 1.2;

      ctx.beginPath();
      ctx.arc(c.ax, c.ay, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(c.bx, c.by, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    ctx.restore();
  }

  /** Subtle luminous shimmer gliding cleanly along active edges, rendered strictly beneath cards. */
  paintEdgeMotion(ctx, now, pal) {
    const focusId = this.hoveredId || this.selectedId;

    ctx.save();
    ctx.translate(this.cam.x, this.cam.y);
    ctx.scale(this.cam.zoom, this.cam.zoom);
    ctx.lineCap = 'round';

    for (const edge of this.edges) {
      if (!edge.active && edge.kind !== 'collision') continue;
      if (focusId && edge.source !== focusId && edge.target !== focusId) continue;
      const c = this.edgeCurve(edge);
      if (!c) continue;
      const color = edgeColor(edge.kind, pal);
      const speedMs = edge.kind === 'collision' ? 1400 : 2100;
      const phase = ((now / speedMs) + (edge.id.length * 0.17)) % 1;
      // Smooth shimmer band travelling from source (0) to target (1) with soft fade at both ends.
      const span = 0.24;
      const center = -span + phase * (1 + span * 2);
      const s0 = Math.max(0, Math.min(1, center - span));
      const s1 = Math.max(0, Math.min(1, center));
      const s2 = Math.max(0, Math.min(1, center + span));
      if (s2 <= 0.001 || s0 >= 0.999) continue;

      const grad = ctx.createLinearGradient(c.ax, c.ay, c.bx, c.by);
      grad.addColorStop(0, hexToRgba(color, 0));
      if (s0 > 0) grad.addColorStop(s0, hexToRgba(color, 0));
      grad.addColorStop(s1, hexToRgba(color, edge.kind === 'collision' ? 0.85 : 0.72));
      if (s2 < 1) grad.addColorStop(s2, hexToRgba(color, 0));
      grad.addColorStop(1, hexToRgba(color, 0));

      ctx.beginPath();
      ctx.moveTo(c.ax, c.ay);
      ctx.bezierCurveTo(c.midX, c.ay, c.midX, c.by, c.bx, c.by);

      // Soft outer sheen
      ctx.globalAlpha = c.alpha * 0.32;
      ctx.strokeStyle = grad;
      ctx.lineWidth = edge.kind === 'collision' ? 6 : 4.5;
      ctx.stroke();

      // Crisp inner shimmer highlight
      ctx.globalAlpha = c.alpha * 0.92;
      ctx.lineWidth = edge.kind === 'collision' ? 2.4 : 2;
      ctx.stroke();
    }

    ctx.restore();
  }

  /** Card-level motion rendered above cards: activity beats and running spinners. */
  paintNodeMotion(ctx, now, pal) {
    const focusId = this.hoveredId || this.selectedId;
    const connected = this.connectedNodeIds(focusId);

    ctx.save();
    ctx.translate(this.cam.x, this.cam.y);
    ctx.scale(this.cam.zoom, this.cam.zoom);

    for (const item of this.pool.values()) {
      if (item.opacity <= 0.02) continue;
      const node = item.data;
      const dim = connected && !connected.has(node.id) ? 0.3 : 1;
      const { w, h, r } = cardBox(node);
      const x = -w / 2;
      // Same place and size as its card, also while it grows into view.
      ctx.save();
      ctx.translate(item.x, item.y);
      ctx.scale(item.scale, item.scale);

      const age = this.flash.age(node.id, now);
      if (age !== null) {
        ctx.globalAlpha = item.opacity * dim;
        const color = node.kind === 'session' || node.kind === 'subagent' ? phaseColor(node.phase, pal) : pal.accent;
        drawBeat(ctx, x, -h / 2, w, h, r, color, age);
      }

      if (node.active && (node.kind === 'session' || node.kind === 'subagent')) {
        ctx.globalAlpha = item.opacity * dim;
        drawMascot(ctx, agentOf(node), x + 24, -h / 2 + 31, 26, { now, color: pal.text, propColor: pal.muted });
      }

      if (node.running && (node.kind === 'file' || node.kind === 'command')) {
        const spin = now / 240;
        ctx.globalAlpha = item.opacity * dim;
        const path = node.kind === 'file' ? node.fullPath || node.label : '';
        const mediaKind = path ? mediaKindFor(path) : null;
        const hasThumb = mediaKind === 'image' && Boolean(getMediaThumbDataUrl(path, node.lastActivityMs));
        const markX = x + leafMarkX(mediaKind, hasThumb);
        if (hasThumb) {
          // Over a picture of any colour the arc needs its own background.
          ctx.beginPath();
          ctx.arc(markX, 0, 15, 0, Math.PI * 2);
          ctx.fillStyle = hexToRgba(pal.bgAlt, 0.72);
          ctx.fill();
        }
        ctx.beginPath();
        ctx.arc(markX, 0, 11, spin, spin + Math.PI * 1.35);
        ctx.strokeStyle = this.leafAccent(node, pal);
        ctx.lineWidth = 1.7;
        ctx.lineCap = 'round';
        ctx.stroke();
      }
      ctx.restore();
    }
    ctx.restore();
  }

  drawWorkspaceNode(ctx, node, pal, isSelected, isHovered) {
    const x = -WS_W / 2;
    const y = -WS_H / 2;
    paintCard(ctx, x, y, WS_W, WS_H, 12, pal, {
      accent: pal.accent,
      border: isSelected || isHovered ? pal.accent : node.active ? hexToRgba(pal.accent, 0.6) : pal.borderLight,
      lineWidth: isSelected ? 2.2 : 1.1,
    });
    drawIcon(ctx, 'folder', x + 27, 0, 23, pal.accent);

    ctx.textAlign = 'left';
    ctx.fillStyle = pal.text;
    ctx.font = `650 13px ${UI_FONT}`;
    ctx.fillText(fitText(ctx, node.label, WS_W - 60), x + 48, -3);
    ctx.fillStyle = pal.muted;
    ctx.font = `500 11px ${UI_FONT}`;
    const agents = this.edges.filter((e) => e.source === node.id && e.kind === 'belongs_to').length;
    ctx.fillText(tPlural('views.projectAgents', agents), x + 48, 15);
  }

  drawSessionNode(ctx, node, pal, isSelected, isHovered) {
    const sess = this.sessions.get(node.id);
    const meta = providerMeta(node.provider);
    const pCol = phaseColor(node.phase, pal);
    const { w, h } = cardBox(node);
    const x = -w / 2;
    const y = -h / 2;

    const isWaitingHuman = Boolean(node.waitingHuman || node.phase === 'waiting_human');
    paintCard(ctx, x, y, w, h, 14, pal, {
      accent: isWaitingHuman ? pal.exec : meta.color,
      border: isWaitingHuman
        ? pal.exec
        : isSelected
          ? pal.text
          : isHovered
            ? meta.color
            : node.active
              ? hexToRgba(meta.color, 0.5)
              : pal.borderLight,
      lineWidth: isWaitingHuman || isSelected ? 2.2 : 1.1,
    });

    // At work it moves, so it is drawn with the motion and not in the layer that is kept.
    const moves = node.active && !this.reducedMotion;
    if (hasLogo(node.provider)) {
      if (!moves) drawMascot(ctx, agentOf(node), x + 24, y + 31, 26, { color: pal.text });
    } else {
      ctx.fillStyle = meta.color;
      ctx.font = `700 12px ${MONO_FONT}`;
      ctx.textAlign = 'center';
      ctx.fillText(meta.emblem, x + 27, y + 33);
    }
    ctx.textAlign = 'left';

    ctx.fillStyle = pal.text;
    ctx.font = `650 13.5px ${UI_FONT}`;
    ctx.fillText(fitText(ctx, node.label, w - 62), x + 49, y + 24);

    // Phase as a pill, then who and where from.
    const tone = node.active ? pCol : pal.muted;
    const phase = phaseLabel(node.phase);
    ctx.font = `650 10.5px ${UI_FONT}`;
    const pill = ctx.measureText(phase).width + 27;
    roundRectPath(ctx, x + 49, y + 33, pill, 17, 8.5);
    ctx.fillStyle = hexToRgba(tone, 0.15);
    ctx.fill();
    drawIcon(ctx, phaseIcon(node.phase), x + 59.5, y + 41.5, 11, tone);
    ctx.fillStyle = tone;
    ctx.fillText(phase, x + 68, y + 45);
    ctx.fillStyle = pal.muted;
    ctx.font = `500 11px ${UI_FONT}`;
    // The model in its own pill, next to the phase; the logo already says the provider.
    let tagsX = x + 57 + pill;
    const model = modelLabel(node.model || sess?.model);
    if (model) {
      ctx.font = `700 10.5px ${UI_FONT}`;
      const chip = fitText(ctx, model, w - 74 - pill);
      const chipW = ctx.measureText(chip).width + 14;
      roundRectPath(ctx, x + 54 + pill, y + 33, chipW, 17, 8.5);
      ctx.fillStyle = hexToRgba(pal.accent, 0.18);
      ctx.fill();
      ctx.strokeStyle = hexToRgba(pal.accent, 0.7);
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = pal.text;
      ctx.fillText(chip, x + 61 + pill, y + 45);
      tagsX = x + 60 + pill + chipW;
    }
    ctx.fillStyle = pal.muted;
    ctx.font = `500 11px ${UI_FONT}`;
    const tags = [model ? '' : meta.label, node.kind === 'subagent' ? t('graph.kind.subagent') : originLabel(sess?.origin)].filter(Boolean).join(' · ');
    const room = x + w - 12 - tagsX;
    if (room > 30) ctx.fillText(fitText(ctx, tags, room), tagsX, y + 45);

    // What it is doing right now, with the icon of that action.
    const last = this.latest.get(sess?.sessionId);
    const action = last ? eventAction(last) : null;
    const text = shortCommand(actionNow(sess) || node.subtitle);
    if (text) {
      ctx.beginPath();
      ctx.moveTo(x + 14, y + 59);
      ctx.lineTo(x + w - 12, y + 59);
      ctx.strokeStyle = hexToRgba(pal.borderLight, 0.9);
      ctx.lineWidth = 1;
      ctx.stroke();
      drawIcon(ctx, action?.icon || phaseIcon(node.phase), x + 23, y + 75, 13, action ? toneColor(action.tone, pal) : pal.muted);
      ctx.fillStyle = pal.muted;
      ctx.font = `500 11px ${MONO_FONT}`;
      ctx.fillText(fitText(ctx, text, w - 50), x + 36, y + 79);
    }
    if (node.plan) this.drawPlan(ctx, node, pal, x, y + SESSION_H);
  }

  /** The step the agent is in and the bar of its plan, one piece per step, like in the Agents tab. */
  drawPlan(ctx, node, pal, x, y) {
    const { plan } = node;
    const total = plan.steps.length;
    const step = planStep(plan);
    // In the green of Codex a running step would look finished.
    const now = node.provider === 'codex' ? pal.accent : providerMeta(node.provider).color;
    const running = step?.state === 'in_progress';
    const [icon, tone] = !step ? ['check-circle', pal.write] : running ? ['checklist', now] : ['checklist', pal.muted];
    drawIcon(ctx, icon, x + 23, y + 3, 13, tone);
    ctx.textAlign = 'left';
    ctx.fillStyle = running ? pal.text : pal.muted;
    ctx.font = `600 11px ${UI_FONT}`;
    const words = !step ? t('agents.progress', { done: plan.done, total }) : running ? step.text : `${t('agents.step.pending')} ${step.text}`;
    ctx.fillText(fitText(ctx, words, SESSION_W - 50), x + 36, y + 7);

    ctx.font = `600 10.5px ${UI_FONT}`;
    ctx.fillStyle = pal.muted;
    const count = `${plan.done}/${total}`;
    const countW = ctx.measureText(count).width;
    ctx.fillText(count, x + SESSION_W - 12 - countW, y + 25);
    const colors = { completed: pal.write, in_progress: now };
    for (const piece of planPieces(plan, SESSION_W - 34 - countW)) {
      roundRectPath(ctx, x + 14 + piece.x, y + 18, piece.w, 6, Math.min(3, piece.w / 2));
      ctx.fillStyle = colors[piece.state] || hexToRgba(pal.text, 0.16);
      ctx.fill();
    }
  }

  leafState(node, ops) {
    if (node.kind === 'command') {
      if (node.running) return node.subtitle === 'background' ? t('leaf.background') : t('leaf.running');
      return node.subtitle === 'error' ? t('leaf.failed') : node.subtitle === 'background' ? t('leaf.background') : t('leaf.command');
    }
    if (node.collision) return t('leaf.collision');
    if (node.running) return ops?.has('edit') || ops?.has('write') ? t('leaf.editing') : t('leaf.reading');
    if (ops?.has('delete')) return t('leaf.deleted');
    if (ops?.has('edit')) return t('leaf.edited');
    if (ops?.has('write')) return t('leaf.created');
    if (ops?.has('search') && !ops.has('read')) return t('leaf.searched');
    return isImagePath(node.fullPath || node.label) ? t('leaf.imageSeen') : t('leaf.read');
  }

  leafAccent(node, pal) {
    const isCmd = node.kind === 'command';
    if (node.collision || (isCmd && node.subtitle === 'error')) return pal.del;
    return toneColor(nodeAction({ ...node, background: isCmd && node.subtitle === 'background' }, this.ops.get(node.id)).tone, pal);
  }

  fileDisplayParts(node) {
    const raw = String(node.fullPath || node.label || '').replaceAll('\\', '/').replace(/\/+$/, '');
    const parts = raw.split('/').filter(Boolean);
    if (parts.length >= 2) {
      const parent = parts[parts.length - 2];
      const file = parts[parts.length - 1];
      if (parent && !/^[a-zA-Z]:$/.test(parent)) return { parent, file };
    }
    return { parent: '', file: node.label || raw };
  }

  drawLeafNode(ctx, node, pal, isSelected, isHovered) {
    const isCmd = node.kind === 'command';
    const ops = this.ops.get(node.id);
    const background = isCmd && node.subtitle === 'background';
    const failed = isCmd && node.subtitle === 'error';
    const action = nodeAction({ ...node, background }, ops);
    const w = LEAF_W;
    const h = LEAF_H;
    const x = -w / 2;
    const y = -h / 2;
    const accent = this.leafAccent(node, pal);

    paintCard(ctx, x, y, w, h, 11, pal, {
      accent,
      border: isSelected ? pal.text : node.collision ? pal.del : isHovered ? accent : pal.borderLight,
      lineWidth: isSelected || node.collision ? 2 : 1,
      tint: node.collision ? 0.14 : 0,
    });
    // Live image thumbnail preview right inside the graph card; fallback to stroke icon while loading.
    const mediaPath = !isCmd ? (node.fullPath || node.label) : '';
    const mediaKind = mediaPath ? mediaKindFor(mediaPath) : null;
    const drewThumb = mediaKind === 'image'
      && drawMediaThumb(ctx, mediaPath, x + THUMB_X, y + 6, THUMB_W, 36, 7, hexToRgba(accent, 0.55), node.lastActivityMs);
    if (!drewThumb) {
      if (mediaKind === 'video' || mediaKind === 'audio') {
        roundRectPath(ctx, x + MEDIA_BOX_X, y + 7, MEDIA_BOX, MEDIA_BOX, 7);
        ctx.fillStyle = hexToRgba(accent, 0.15);
        ctx.fill();
        drawIcon(ctx, mediaKind === 'video' ? 'sparkles' : 'activity', x + leafMarkX(mediaKind, false), 0, node.running ? 12 : 16, accent);
      } else {
        drawIcon(ctx, action.icon, x + LEAF_ICON_X, 0, node.running ? 12 : 18, accent);
      }
    }
    const textX = drewThumb ? x + THUMB_X + THUMB_W + 8 : mediaKind === 'video' || mediaKind === 'audio' ? x + 50 : x + 44;
    const room = w - (textX - x) - 10;
    ctx.textAlign = 'left';
    if (isCmd) {
      ctx.fillStyle = pal.text;
      ctx.font = `600 ${node.detail ? 12 : 11.5}px ${node.detail ? UI_FONT : MONO_FONT}`;
      ctx.fillText(fitText(ctx, nodeName(node), room), textX, -3);
    } else {
      const { parent, file } = this.fileDisplayParts(node);
      const fileFont = `600 11.5px ${MONO_FONT}`;
      const dirFont = `500 9.5px ${MONO_FONT}`;
      if (parent) {
        ctx.font = fileFont;
        const maxFileRoom = Math.min(room, Math.max(room * 0.58, ctx.measureText(file).width));
        const shownFile = fitMiddle(ctx, file, maxFileRoom);
        const fileW = ctx.measureText(shownFile).width;
        const dirRoom = room - fileW - 2;
        if (dirRoom >= 24) {
          ctx.font = dirFont;
          const slashW = ctx.measureText('/').width;
          const shownParent = fitText(ctx, parent, Math.max(12, dirRoom - slashW));
          const prefix = `${shownParent}/`;
          const prefixW = ctx.measureText(prefix).width;
          ctx.fillStyle = pal.muted;
          ctx.fillText(prefix, textX, -3);
          ctx.font = fileFont;
          ctx.fillStyle = pal.text;
          ctx.fillText(shownFile, textX + prefixW, -3);
        } else {
          ctx.fillStyle = pal.text;
          ctx.fillText(fitMiddle(ctx, file, room), textX, -3);
        }
      } else {
        ctx.fillStyle = pal.text;
        ctx.font = fileFont;
        ctx.fillText(fitMiddle(ctx, file, room), textX, -3);
      }
    }

    // A running call shows how long it has been running; the rest, how often and how long ago.
    const when = node.running ? elapsed(Date.now() - node.lastActivityMs) : ago(node.lastActivityMs);
    const count = (node.eventCount || 0) > 1 ? `×${node.eventCount}` : '';
    ctx.fillStyle = node.running || node.collision || failed ? accent : pal.muted;
    ctx.font = `500 11px ${UI_FONT}`;
    ctx.fillText(fitText(ctx, [this.leafState(node, ops), count, when].filter(Boolean).join(' · '), room), textX, 14);
  }
}
