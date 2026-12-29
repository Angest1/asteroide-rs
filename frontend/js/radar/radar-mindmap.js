/**
 * Vista 4: Mapa Mental — Functional Radial Cognitive Mind Map (Canvas 2D, 60 FPS).
 * Organizes live AI activity as a readable radial mind map:
 *   Center: Active Workspace(s)
 *   Inner Ring: Agent Sessions (node radius = activity volume, color = provider, ring = phase)
 *   Outer Branches: Files & Commands grouped cleanly by parent agent (distance = recency, thickness = weight)
 * Smooth AnimatedNodePool transitions (zero flicker) + pan/zoom.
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
  fitCanvas,
  fitText,
  freeArea,
  hexToRgba,
  phaseColor,
  readRadarPalette,
  releaseCanvas,
  roundRectPath,
  sortNodesStable,
} from './radar-anim.js';
import { onLogoReady } from '../brand-logos.js';
import { agentOf, drawMascot } from './status/mascot-canvas.js';
import { t as tr } from '../i18n.js';
import { drawIcon, nodeAction, nodeOps, phaseIcon, toneColor } from './radar-icons.js';
import { nodeName } from './radar-model.js';
import { phaseLabel, providerMeta } from './radar-graph.js';

const UI_FONT = '"Segoe UI", system-ui, sans-serif';
const MONO_FONT = '"JetBrains Mono", Consolas, monospace';

export class RadarMindMapCanvas {
  constructor(canvas, { onSelectNode, onHoverNode }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSelectNode = onSelectNode;
    this.onHoverNode = onHoverNode;

    this.nodes = [];
    this.edges = [];
    this.pool = new AnimatedNodePool({ posSpeed: 8.5, fadeSpeed: 7.5 });
    this.cam = new SmoothCamera();
    this.frame = new AutoFrame(canvas);
    // Room taken by the floating panels.
    this.inset = { left: 0, right: 0, bottom: 0 };
    this.selectedId = null;
    this.hoveredId = null;
    this.hasInitialLayout = false;

    this.dragging = false;
    this.dragMoved = false;
    this.dragStart = { x: 0, y: 0 };
    this.camStart = { x: 0, y: 0 };

    this.visible = false;
    // The still part is painted apart and reused; each frame only adds what moves.
    this.scene = document.createElement('canvas');
    this.sceneCtx = this.scene.getContext('2d');
    this.sceneKey = '';
    this.version = 0;
    this.loop = createLoop((now, dt) => this.frameStep(now, dt), () => this.visible);
    this.reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches || false;
    this.ops = new Map();
    this.flash = new ActivityPulse();

    this.bindEvents();
    this.resize();
    onLogoReady(() => {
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
      const nextId = hit ? hit.id : null;
      if (nextId !== this.hoveredId) {
        this.hoveredId = nextId;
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
      this.zoomAround(e.clientX - rect.left, e.clientY - rect.top, e.deltaY < 0 ? 1.12 : 0.89);
    }, { passive: false });
  }

  zoomAround(screenX, screenY, factor) {
    const prev = this.cam.tzoom;
    this.frame.set('user');
    const next = Math.min(2.4, Math.max(0.05, prev * factor));
    const wx = (screenX - this.cam.tx) / prev;
    const wy = (screenY - this.cam.ty) / prev;
    this.cam.setTarget(screenX - wx * next, screenY - wy * next, next);
    this.loop.start();
  }

  zoomBy(factor) {
    const free = this.free();
    this.zoomAround(free.cx, free.cy, factor);
  }

  free() {
    return freeArea(canvasSize(this.canvas), this.inset);
  }

  fitToView(immediate = false) {
    this.frame.set(null);
    const rect = canvasSize(this.canvas);
    if (!rect.width || !rect.height) return;
    // Real rectangle of the cards, not a circle: a wide window is used in full.
    const box = { minX: -150, maxX: 150, minY: -100, maxY: 100 };
    for (const item of this.pool.values()) {
      if (item.exiting) continue;
      box.minX = Math.min(box.minX, item.tx - 104);
      box.maxX = Math.max(box.maxX, item.tx + 104);
      box.minY = Math.min(box.minY, item.ty - 44);
      // An agent has its name card underneath.
      box.maxY = Math.max(box.maxY, item.ty + (item.data.kind === 'session' ? 80 : 44));
    }
    const free = this.free();
    const width = Math.max(120, free.width - 48);
    const height = Math.max(120, free.height - 88);
    const zoom = Math.min(1.2, width / (box.maxX - box.minX), height / (box.maxY - box.minY));
    const x = free.cx - ((box.minX + box.maxX) / 2) * zoom;
    const y = free.top + 24 + height / 2 - ((box.minY + box.maxY) / 2) * zoom;
    if (immediate || this.reducedMotion) this.cam.setImmediate(x, y, zoom);
    else this.cam.setTarget(x, y, zoom);
    this.loop.start();
  }

  clearSelection() {
    this.selectedId = null;
    if (this.frame.hold === 'focus') this.fitToView();
    this.loop.start();
  }

  setInset(inset) {
    const next = changedInset(this.inset, inset);
    if (!next) return;
    this.inset = next;
    this.relayout();
  }

  /** The room changed: arrange for its new shape and frame again, unless the user is looking at something. */
  relayout() {
    const { width, height } = canvasSize(this.canvas);
    if (!this.frame.on || !this.hasInitialLayout || !width || !height) return;
    this.pool.sync(this.computeRadialMindMap(), this.reducedMotion);
    this.version += 1;
    this.fitToView();
  }

  focusNode(nodeId) {
    const item = this.pool.get(nodeId);
    if (!item) return;
    const free = this.free();
    this.selectedId = nodeId;
    this.frame.set('focus');
    const z = Math.max(this.cam.tzoom, 1.0);
    this.cam.setTarget(free.cx - item.tx * z, free.cy - item.ty * z, z);
    this.loop.start();
  }

  resize() {
    if (!fitCanvas(this.canvas, this.ctx)) return;
    this.relayout();
    const free = this.free();
    if (!this.hasInitialLayout) this.cam.setImmediate(free.cx, free.cy, 1);
    this.draw(performance.now());
  }

  setVisible(isVisible) {
    this.visible = isVisible;
    if (isVisible) {
      this.resize();
      this.loop.start();
    } else {
      this.loop.stop();
      this.sceneKey = '';
      releaseCanvas(this.canvas);
      releaseCanvas(this.scene);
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
    this.ops = nodeOps(this.edges);
    this.flash.updateNodes(this.nodes);
    const targets = this.computeRadialMindMap();
    const isFirst = !this.hasInitialLayout && targets.size > 0;
    this.pool.sync(targets, isFirst || this.reducedMotion);
    if (targets.size > 0) this.hasInitialLayout = true;
    if (this.frame.hold === 'focus' && !targets.has(this.selectedId)) this.frame.set(null);
    if (autoFit || isFirst || (this.frame.on && !this.dragging)) this.fitToView(isFirst);
    // Between updates only the agents at work move: the beats and the cards ask for their own frames.
    this.alive = !this.reducedMotion && this.nodes.some((n) => n.kind === 'session' && n.active);
    this.version += 1;
    this.loop.start();
  }

  computeRadialMindMap() {
    const workspaces = sortNodesStable(this.nodes.filter((n) => n.kind === 'workspace'));
    const sessions = sortNodesStable(this.nodes.filter((n) => n.kind === 'session'));
    const leaves = sortNodesStable(this.nodes.filter((n) => n.kind === 'file' || n.kind === 'command'));
    const targets = new Map();

    // The finished layout is widened to the shape of the free room.
    const free = this.free();
    this.stretch = Math.max(1, Math.min(1.45, free.width / Math.max(1, free.height)));

    // Agents of one project stay together, and the project sits on their side.
    const projectOf = new Map(this.edges.filter((e) => e.kind === 'belongs_to').map((e) => [e.target, e.source]));
    const order = new Map(workspaces.map((ws, idx) => [ws.id, idx]));
    const ordered = [...sessions].sort((a, b) => (order.get(projectOf.get(a.id)) ?? 0) - (order.get(projectOf.get(b.id)) ?? 0));
    // With one or two agents they go to the sides: windows are wider than tall.
    const start = sessions.length <= 2 ? Math.PI : -Math.PI / 2;
    const sessionAngles = new Map(ordered.map((s, idx) => [s.id, start + (idx / Math.max(1, ordered.length)) * Math.PI * 2]));

    const wsRadius = workspaces.length === 1 ? 0 : Math.max(72, (workspaces.length * 140) / (Math.PI * 2));
    workspaces.forEach((ws, idx) => {
      const own = ordered.filter((s) => projectOf.get(s.id) === ws.id).map((s) => sessionAngles.get(s.id));
      const ang = own.length
        ? Math.atan2(own.reduce((sum, a) => sum + Math.sin(a), 0), own.reduce((sum, a) => sum + Math.cos(a), 0))
        : start + (idx / Math.max(1, workspaces.length)) * Math.PI * 2;
      targets.set(ws.id, { x: Math.cos(ang) * wsRadius, y: Math.sin(ang) * wsRadius, data: ws, meta: { ang } });
    });

    // Agent sessions on balanced radial sectors
    const sessRadius = Math.max(170, wsRadius + 110, (sessions.length * 150) / (Math.PI * 2));
    for (const s of ordered) {
      const ang = sessionAngles.get(s.id);
      targets.set(s.id, { x: Math.cos(ang) * sessRadius, y: Math.sin(ang) * sessRadius, data: s, meta: { ang } });
    }

    // Map each leaf to its primary session parent
    const parentByLeaf = new Map();
    for (const e of this.edges) {
      if (e.kind !== 'belongs_to' && e.kind !== 'delegates' && !parentByLeaf.has(e.target)) {
        parentByLeaf.set(e.target, e.source);
      }
    }
    const groups = new Map();
    for (const leaf of leaves) {
      const pid = parentByLeaf.get(leaf.id) || '__root__';
      if (!groups.has(pid)) groups.set(pid, []);
      groups.get(pid).push(leaf);
    }

    // Room of each agent with its name card underneath.
    const taken = [...targets.values()].map(({ x, y }) => ({ x, y: y + 24, w: 104, h: 58 }));
    const sectorSize = (Math.PI * 2) / Math.max(1, sessions.length);
    for (const [pid, group] of groups.entries()) {
      const centerAng = sessionAngles.get(pid) ?? 0;
      // Each leaf takes the free place nearest to its agent, so no label covers another.
      const half = Math.min(Math.PI, Math.max(0.2, sectorSize * 0.46));
      for (const leaf of group) {
        let spot = null;
        for (let r = sessRadius + 80; !spot; r += 36) {
          const step = 30 / r;
          for (let k = 0; k * step <= half && !spot; k += 1) {
            for (const ang of k ? [centerAng + k * step, centerAng - k * step] : [centerAng]) {
              const x = Math.cos(ang) * r;
              const y = Math.sin(ang) * r;
              if (taken.some((t) => Math.abs(t.x - x) < (t.w + 116) / this.stretch && Math.abs(t.y - y) < t.h + 17)) continue;
              spot = { x, y, ang };
              break;
            }
          }
        }
        taken.push({ x: spot.x, y: spot.y, w: 116, h: 17 });
        targets.set(leaf.id, { x: spot.x, y: spot.y, data: leaf, meta: { ang: spot.ang } });
      }
    }

    for (const target of targets.values()) target.x *= this.stretch;
    return targets;
  }

  hitTest(sx, sy) {
    const wx = (sx - this.cam.x) / this.cam.zoom;
    const wy = (sy - this.cam.y) / this.cam.zoom;
    const items = [...this.pool.values()];
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const it = items[i];
      if (it.exiting || it.opacity < 0.2) continue;
      const hitR = it.data.kind === 'session' ? 30 : it.data.kind === 'workspace' ? 28 : 22;
      if (Math.hypot(wx - it.x, wy - it.y) <= hitR) return it.data;
    }
    return null;
  }

  draw(now) {
    const ctx = this.ctx;
    const rect = canvasSize(this.canvas);
    if (!rect.width || !rect.height) return;
    const pal = readRadarPalette();
    const { width, height } = this.canvas;

    const key = [this.cam.x, this.cam.y, this.cam.zoom, width, height, this.hoveredId, this.selectedId, pal.theme, this.version].join('|');
    if (key !== this.sceneKey) {
      this.sceneKey = key;
      if (this.scene.width !== width || this.scene.height !== height) {
        this.scene.width = width;
        this.scene.height = height;
      }
      this.paintScene(this.sceneCtx, rect, pal);
    }

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(this.scene, 0, 0);
    ctx.restore();
    if (!this.reducedMotion) this.paintMotion(ctx, now, pal);
  }

  sessionRadius(node) {
    return Math.min(30, 20 + Math.log2((node.eventCount || 1) + 1) * 1.8);
  }

  paintScene(ctx, rect, pal) {
    const dpr = this.canvas.width / rect.width;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);

    ctx.save();
    ctx.translate(this.cam.x, this.cam.y);
    ctx.scale(this.cam.zoom, this.cam.zoom);

    // Distance rings: projects in the middle, then agents, then what they touched.
    ctx.save();
    ctx.strokeStyle = hexToRgba(pal.muted, 0.14);
    ctx.setLineDash([4, 6]);
    for (const r of [185, 345]) {
      ctx.beginPath();
      ctx.ellipse(0, 0, r * (this.stretch || 1), r, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();

    const focusId = this.hoveredId || this.selectedId;
    const maxWeight = Math.max(1, ...this.edges.map((e) => e.weight || 1));

    // 1. Curved branches, thicker the more they were used
    for (const edge of this.edges) {
      const a = this.pool.get(edge.source);
      const b = this.pool.get(edge.target);
      if (!a || !b) continue;
      const pairOp = Math.min(a.opacity, b.opacity);
      if (pairOp <= 0.02) continue;

      const isFocus = focusId && (edge.source === focusId || edge.target === focusId);
      const dimmed = focusId && !isFocus;
      const wRatio = Math.min(1, (edge.weight || 1) / maxWeight);

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.quadraticCurveTo((a.x + b.x) * 0.48, (a.y + b.y) * 0.48, b.x, b.y);
      ctx.strokeStyle = edgeColor(edge.kind, pal);
      ctx.globalAlpha = pairOp * (isFocus ? 0.92 : dimmed ? 0.12 : edge.active ? 0.62 : 0.3);
      ctx.lineCap = 'round';
      ctx.lineWidth = edge.kind === 'collision' ? 2.8 : 1.2 + wRatio * 2.8;
      ctx.stroke();
      ctx.restore();
    }

    // 2. Cards, leaves first so agents and projects stay on top
    const order = { file: 0, command: 0, session: 1, workspace: 2 };
    const items = [...this.pool.values()].sort((a, b) => order[a.data.kind] - order[b.data.kind]);
    for (const item of items) {
      if (item.opacity <= 0.02) continue;
      const n = item.data;
      const isSel = n.id === this.selectedId || n.id === this.hoveredId;
      const dimmed = focusId && !isSel && !this.edges.some((e) => (e.source === focusId && e.target === n.id) || (e.target === focusId && e.source === n.id));

      ctx.save();
      ctx.translate(item.x, item.y);
      ctx.scale(item.scale, item.scale);
      ctx.globalAlpha = item.opacity * (dimmed ? 0.28 : 1);
      if (n.kind === 'workspace') this.drawProject(ctx, n, pal, isSel);
      else if (n.kind === 'session') this.drawAgent(ctx, n, pal, isSel);
      else this.drawLeaf(ctx, n, pal, isSel);
      ctx.restore();
    }

    ctx.restore();
  }

  drawProject(ctx, n, pal, isSel) {
    paintCard(ctx, -92, -24, 184, 48, 14, pal, { accent: pal.accent, border: hexToRgba(pal.accent, isSel ? 1 : 0.65), lineWidth: isSel ? 2.2 : 1.2 });
    drawIcon(ctx, 'folder', -67, 0, 22, pal.accent);
    ctx.textAlign = 'left';
    ctx.fillStyle = pal.text;
    ctx.font = `700 12.5px ${UI_FONT}`;
    ctx.fillText(fitText(ctx, n.label, 132), -48, -2);
    ctx.fillStyle = pal.muted;
    ctx.font = `500 10.5px ${UI_FONT}`;
    ctx.fillText(tr('graph.kind.workspace'), -48, 13);
  }

  drawAgent(ctx, n, pal, isSel) {
    const meta = providerMeta(n.provider);
    const tone = n.active ? phaseColor(n.phase, pal) : pal.muted;
    const r = this.sessionRadius(n);

    ctx.beginPath();
    ctx.arc(0, 0, r + 6, 0, Math.PI * 2);
    ctx.fillStyle = hexToRgba(meta.color, 0.12);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.fillStyle = pal.surfaceRaised;
    ctx.fill();
    ctx.lineWidth = isSel ? 2.6 : 1.6;
    ctx.strokeStyle = isSel ? pal.text : meta.color;
    ctx.stroke();
    // At work it moves, so it is drawn with the motion and not in the layer that is kept.
    if (!n.active || this.reducedMotion) drawMascot(ctx, agentOf(n), 0, 2, r * 1.05, { color: pal.text });

    // Name and phase on their own card, readable over the branches.
    const phase = phaseLabel(n.phase);
    ctx.font = `650 11.5px ${UI_FONT}`;
    const title = fitText(ctx, n.label, 184);
    const titleW = ctx.measureText(title).width;
    ctx.font = `600 10.5px ${UI_FONT}`;
    const phaseW = ctx.measureText(phase).width + 15;
    const model = modelLabel(n.model);
    ctx.font = `700 10.5px ${UI_FONT}`;
    const modelW = model ? ctx.measureText(model).width + 10 : 0;
    const w = Math.max(titleW, phaseW + modelW) + 22;
    const top = r + 10;
    roundRectPath(ctx, -w / 2, top, w, 36, 10);
    ctx.fillStyle = pal.surface;
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = pal.borderLight;
    ctx.stroke();
    ctx.textAlign = 'center';
    ctx.fillStyle = pal.text;
    ctx.font = `650 11.5px ${UI_FONT}`;
    ctx.fillText(title, 0, top + 15);
    ctx.textAlign = 'left';
    ctx.fillStyle = tone;
    ctx.font = `600 10.5px ${UI_FONT}`;
    const left = -(phaseW + modelW) / 2;
    drawIcon(ctx, phaseIcon(n.phase), left + 5.5, top + 25.5, 11, tone);
    ctx.fillText(phase, left + 15, top + 29);
    if (model) {
      ctx.fillStyle = pal.accent;
      ctx.font = `700 10.5px ${UI_FONT}`;
      ctx.fillText(model, left + phaseW + 10, top + 29);
    }
  }

  leafBox(ctx, n) {
    ctx.font = `500 11px ${MONO_FONT}`;
    const label = fitText(ctx, nodeName(n), 184);
    return { label, w: ctx.measureText(label).width + 40 };
  }

  leafColor(n, pal) {
    const action = nodeAction({ ...n, background: n.kind === 'command' && n.subtitle === 'background' }, this.ops.get(n.id));
    return { icon: action.icon, color: n.collision ? pal.del : toneColor(action.tone, pal) };
  }

  drawLeaf(ctx, n, pal, isSel) {
    const { icon, color } = this.leafColor(n, pal);
    const { label, w } = this.leafBox(ctx, n);
    paintCard(ctx, -w / 2, -15, w, 30, 10, pal, {
      accent: color,
      border: isSel ? pal.text : n.collision ? pal.del : pal.borderLight,
      lineWidth: isSel || n.collision ? 1.8 : 1,
      tint: n.collision ? 0.14 : 0,
    });
    drawIcon(ctx, icon, -w / 2 + 17, 0, 14, color);
    ctx.fillStyle = pal.text;
    ctx.textAlign = 'left';
    ctx.font = `500 11px ${MONO_FONT}`;
    ctx.fillText(label, -w / 2 + 29, 4);
  }

  /** Whether another node has the attention and this one is no part of it. */
  isDimmed(n) {
    const focusId = this.hoveredId || this.selectedId;
    if (!focusId || n.id === focusId) return false;
    return !this.edges.some((e) => (e.source === focusId && e.target === n.id) || (e.target === focusId && e.source === n.id));
  }

  /** Steady rings of the live agents and the beat of a new action, on top of the scene. */
  paintMotion(ctx, now, pal) {
    ctx.save();
    ctx.translate(this.cam.x, this.cam.y);
    ctx.scale(this.cam.zoom, this.cam.zoom);
    for (const item of this.pool.values()) {
      if (item.opacity <= 0.02) continue;
      const n = item.data;
      const age = this.flash.age(n.id, now);
      // Same place and size as its card, also while it grows into view.
      ctx.save();
      ctx.translate(item.x, item.y);
      ctx.scale(item.scale, item.scale);
      if (n.kind === 'session') {
        const r = this.sessionRadius(n);
        if (n.active) {
          ctx.globalAlpha = item.opacity * 0.38;
          ctx.beginPath();
          ctx.arc(0, 0, r + 8, 0, Math.PI * 2);
          ctx.strokeStyle = phaseColor(n.phase, pal);
          ctx.lineWidth = 2;
          ctx.stroke();
          ctx.globalAlpha = item.opacity * (this.isDimmed(n) ? 0.28 : 1);
          drawMascot(ctx, agentOf(n), 0, 2, r * 1.05, { now, color: pal.text, propColor: pal.muted });
        }
        if (age !== null) {
          ctx.globalAlpha = item.opacity;
          drawBeat(ctx, -r, -r, r * 2, r * 2, r, phaseColor(n.phase, pal), age);
        }
      } else if (age !== null) {
        ctx.globalAlpha = item.opacity;
        const w = n.kind === 'workspace' ? 184 : this.leafBox(ctx, n).w;
        const h = n.kind === 'workspace' ? 48 : 30;
        drawBeat(ctx, -w / 2, -h / 2, w, h, n.kind === 'workspace' ? 14 : 10, n.kind === 'workspace' ? pal.accent : this.leafColor(n, pal).color, age);
      }
      ctx.restore();
    }
    ctx.restore();
  }
}
