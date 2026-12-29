/**
 * Vista 2: Red Sináptica 3D — Interactive 3D Neural Activation Cortex.
 * Replaces the decorative sonar sweep with a true functional 3D neural architecture:
 *   Layer 0 (Z = -210): Workspaces (Input Context)
 *   Layer 1 (Z =  -40): Agent Sessions (Hidden Cognitive Neurons, sized by activity & phase ring)
 *   Layer 2 (Z = +150): Touched Files & Commands (Output / Mutation Layer, collision flares)
 * Zero-dependency 3D projection (60 FPS, tiny binary footprint, strict CSP safe).
 * Drag to orbit in 3D, scroll to zoom, click any neuron to inspect.
 */
import { modelLabel } from '../format.js';
import {
  AnimatedNodePool,
  AutoFrame,
  FPS,
  createLoop,
  canvasSize,
  changedInset,
  dampFactor,
  fitCanvas,
  fitText,
  freeArea,
  edgeColor,
  hexToRgba,
  phaseColor,
  project3D,
  readRadarPalette,
  releaseCanvas,
  rotate3D,
  sortNodesStable,
} from './radar-anim.js';
import { onLogoReady } from '../brand-logos.js';
import { agentOf, drawMascot } from './status/mascot-canvas.js';
import { t as tr } from '../i18n.js';
import { drawIcon, nodeAction, nodeOps, toneColor } from './radar-icons.js';
import { nodeName } from './radar-model.js';
import { phaseLabel, providerMeta } from './radar-graph.js';

export class RadarCortex3DCanvas {
  constructor(canvas, { onSelectNode, onHoverNode }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSelectNode = onSelectNode;
    this.onHoverNode = onHoverNode;

    this.nodes = [];
    this.edges = [];
    this.pool = new AnimatedNodePool({ posSpeed: 8.5, fadeSpeed: 7.5 });
    this.projected = [];

    this.yaw = -0.34;
    this.pitch = 0.22;
    this.targetYaw = -0.34;
    this.targetPitch = 0.22;
    this.zoom = 1;
    this.frame = new AutoFrame(canvas);
    // Room taken by the floating panels, and how far it moves the centre of the orbit.
    this.inset = { left: 0, right: 0, bottom: 0 };
    this.shift = { x: 0, y: 0 };
    this.targetZoom = 1;
    this.autoOrbit = true;

    this.dragging = false;
    this.dragMoved = false;
    this.dragStart = { x: 0, y: 0 };
    this.rotStart = { yaw: 0, pitch: 0 };

    this.selectedId = null;
    this.hoveredId = null;
    this.visible = false;
    this.loop = createLoop((now, dt) => this.frameStep(now, dt), () => this.visible);
    this.hasInitialLayout = false;
    this.reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches || false;

    this.ops = new Map();
    this.bindEvents();
    this.resize();
    onLogoReady(() => this.loop.start());
  }

  bindEvents() {
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.canvas.parentElement || this.canvas);

    this.canvas.addEventListener('pointerdown', (e) => {
      this.dragging = true;
      this.dragMoved = false;
      this.autoOrbit = false;
      this.dragStart = { x: e.clientX, y: e.clientY };
      this.rotStart = { yaw: this.targetYaw, pitch: this.targetPitch };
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
        this.targetYaw = this.rotStart.yaw + dx * 0.007;
        this.targetPitch = Math.max(-1.05, Math.min(1.05, this.rotStart.pitch + dy * 0.006));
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
        this.selectedId = hit ? hit.id : null;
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
      const factor = e.deltaY < 0 ? 1.1 : 0.91;
      this.zoomBy(factor);
    }, { passive: false });
  }

  resize() {
    if (!fitCanvas(this.canvas, this.ctx)) return;
    if (this.frame.on) this.frameZoom();
    this.draw(performance.now());
  }

  setInset(inset) {
    const next = changedInset(this.inset, inset);
    if (!next) return;
    this.inset = next;
    if (!this.visible) this.shift = this.shiftTarget();
    if (this.frame.on) this.frameZoom();
    if (this.visible) this.loop.start();
  }

  shiftTarget() {
    return { x: (this.inset.left - this.inset.right) / 2, y: ((this.inset.top || 0) - this.inset.bottom) / 2 };
  }

  setVisible(isVisible) {
    this.visible = isVisible;
    if (isVisible) {
      this.resize();
      this.loop.start();
    } else {
      this.loop.stop();
      releaseCanvas(this.canvas);
    }
  }

  frameStep(now, dt) {
    if (this.autoOrbit && !this.dragging && !this.reducedMotion) this.targetYaw += dt * 0.09;
    const k = this.reducedMotion ? 1 : dampFactor(9, dt);
    this.yaw += (this.targetYaw - this.yaw) * k;
    this.pitch += (this.targetPitch - this.pitch) * k;
    this.zoom += (this.targetZoom - this.zoom) * k;
    const shift = this.shiftTarget();
    this.shift.x += (shift.x - this.shift.x) * k;
    this.shift.y += (shift.y - this.shift.y) * k;
    this.pool.step(dt, this.reducedMotion);
    this.draw(now);
    return FPS.live;
  }

  setData(snapshot) {
    this.nodes = snapshot?.nodes || [];
    this.edges = snapshot?.edges || [];
    this.ops = nodeOps(this.edges);
    const targets = this.compute3DLayout();
    const isFirst = !this.hasInitialLayout && targets.size > 0;
    this.pool.sync(targets, isFirst || this.reducedMotion);
    if (targets.size > 0) this.hasInitialLayout = true;
    if (this.frame.on) this.frameZoom();
    this.loop.start();
  }

  /** Zoom that keeps every node on screen from any angle of the orbit. */
  frameZoom() {
    const rect = canvasSize(this.canvas);
    if (!rect.width || !rect.height || !this.pool.size) return;
    let around = 200;
    let tall = 120;
    for (const item of this.pool.values()) {
      if (item.exiting) continue;
      const flat = Math.hypot(item.tx, item.tz);
      around = Math.max(around, flat);
      tall = Math.max(tall, Math.abs(item.ty) * Math.cos(0.22) + flat * Math.sin(0.22));
    }
    const fov = Math.min(rect.width, rect.height) * 1.15;
    const free = freeArea(rect, this.inset);
    const span = (r) => (fov * r) / Math.sqrt(860 * 860 - Math.min(r, 700) ** 2);
    this.targetZoom = Math.max(0.05, Math.min(1.4, (free.width / 2 - Math.min(70, free.width * 0.16)) / span(around), (free.height / 2 - 64) / span(tall)));
  }

  zoomBy(factor) {
    this.frame.set('user');
    this.targetZoom = Math.min(2.6, Math.max(0.05, this.targetZoom * factor));
    this.loop.start();
  }

  fitToView() {
    this.targetYaw = -0.34;
    this.targetPitch = 0.22;
    this.frame.set(null);
    this.frameZoom();
    this.autoOrbit = true;
    this.loop.start();
  }

  clearSelection() {
    this.selectedId = null;
    this.loop.start();
  }

  focusNode(nodeId) {
    this.selectedId = nodeId;
    this.autoOrbit = false;
    this.loop.start();
  }

  /**
   * 3-Plane Neural Network Architecture in 3D space:
   *   X: semantic layer axis (-260 Input/Workspaces -> 0 Hidden/Agents -> +260 Output/Files&Cmds)
   *   Y, Z: circular / grid distribution within each neural layer so synapses never collapse
   */
  compute3DLayout() {
    const workspaces = sortNodesStable(this.nodes.filter((n) => n.kind === 'workspace'));
    const sessions = sortNodesStable(this.nodes.filter((n) => n.kind === 'session'));
    const leaves = sortNodesStable(this.nodes.filter((n) => n.kind === 'file' || n.kind === 'command'));

    const targets = new Map();

    // Layer 0 (Input: Workspaces) at x = -270
    workspaces.forEach((ws, idx) => {
      const span = workspaces.length;
      const y = span === 1 ? 0 : ((idx / (span - 1)) - 0.5) * Math.min(240, span * 78);
      const z = span <= 2 ? 0 : Math.sin(idx * 1.4) * 70;
      targets.set(ws.id, { x: -270, y, z, data: ws });
    });

    // Layer 1 (Hidden: Cognitive Agent Neurons) at x = 0 in a 3D ring
    sessions.forEach((s, idx) => {
      const span = Math.max(1, sessions.length);
      if (span === 1) {
        targets.set(s.id, { x: 0, y: 0, z: 0, data: s });
      } else {
        const ang = (idx / span) * Math.PI * 2 - Math.PI / 2;
        const rY = Math.min(165, 68 + span * 14);
        const rZ = Math.min(155, 62 + span * 12);
        targets.set(s.id, {
          x: s.active ? 10 : -15,
          y: Math.sin(ang) * rY,
          z: Math.cos(ang) * rZ,
          data: s,
        });
      }
    });

    // Layer 2 (Output: Mutated/Read Files & Commands) at x = +270 in a golden-spiral 3D disc
    const golden = Math.PI * (3 - Math.sqrt(5));
    leaves.forEach((leaf, idx) => {
      const span = Math.max(1, leaves.length);
      const r = span === 1 ? 0 : Math.sqrt((idx + 0.5) / span) * Math.min(220, 95 + span * 5);
      const ang = idx * golden;
      // Collisions pop slightly forward along X so they stand out in 3D space
      const xLayer = leaf.collision ? 235 : 275 + (leaf.kind === 'command' ? 28 : 0);
      targets.set(leaf.id, {
        x: xLayer,
        y: Math.sin(ang) * r,
        z: Math.cos(ang) * r,
        data: leaf,
      });
    });

    return targets;
  }

  hitTest(sx, sy) {
    for (let i = this.projected.length - 1; i >= 0; i -= 1) {
      const p = this.projected[i];
      if (Math.hypot(sx - p.sx, sy - p.sy) <= p.hitR) return p.item.data;
    }
    return null;
  }

  draw(now) {
    const ctx = this.ctx;
    const rect = canvasSize(this.canvas);
    if (!rect.width || !rect.height) return;
    const pal = readRadarPalette();

    ctx.clearRect(0, 0, rect.width, rect.height);

    const cx = rect.width / 2 + this.shift.x;
    const cy = rect.height / 2 + 8 + this.shift.y;
    const fov = Math.min(rect.width, rect.height) * 1.15 * this.zoom;
    const camDist = 860;

    // Draw subtle 3D layer reference planes (Input / Cognitive / Output)
    const layers = [
      { x: -270, label: tr('views.projects'), color: pal.accent },
      { x: 0, label: tr('views.agents'), color: pal.think },
      { x: 275, label: tr('common.filesAndCommands'), color: pal.write },
    ];
    for (const layer of layers) {
      this.drawLayerPlane(ctx, layer, cx, cy, fov, camDist, pal);
    }

    // Project all nodes into 2D screen space
    const projMap = new Map();
    const projectedList = [];
    // Many nodes are drawn smaller so they do not pile up.
    const crowd = Math.max(0.5, Math.min(1, Math.sqrt(36 / Math.max(1, this.pool.size))));
    for (const item of this.pool.values()) {
      if (item.opacity <= 0.02) continue;
      const rot = rotate3D(item.x, item.y, item.z, this.yaw, this.pitch);
      const pr = project3D(rot.x, rot.y, rot.z, cx, cy, fov, camDist);
      if (!pr) continue;
      const baseR = item.data.kind === 'session'
        ? Math.min(28, 15 + Math.log2((item.data.eventCount || 1) + 1) * 2.4)
        : item.data.kind === 'workspace'
          ? 18
          : Math.min(15, 7.5 + Math.log2((item.data.eventCount || 1) + 1) * 1.4);
      const entry = {
        item,
        sx: pr.sx,
        sy: pr.sy,
        scale: pr.scale * item.scale,
        depth: pr.depth,
        radius: baseR * crowd * pr.scale * item.scale,
        hitR: Math.max(12, baseR * pr.scale * item.scale + 6),
      };
      projMap.set(item.id, entry);
      projectedList.push(entry);
    }

    // Painter's algorithm: farthest first
    projectedList.sort((a, b) => b.depth - a.depth);
    this.projected = projectedList;

    const focusId = this.hoveredId || this.selectedId;
    const maxWeight = Math.max(1, ...this.edges.map((e) => e.weight || 1));
    const pulse = 0.5; // A steady halo: it does not beat without news.

    // 1. Draw 3D weighted synapses
    for (const edge of this.edges) {
      const a = projMap.get(edge.source);
      const b = projMap.get(edge.target);
      if (!a || !b) continue;
      const pairOp = Math.min(a.item.opacity, b.item.opacity);
      if (pairOp <= 0.02) continue;

      const isFocus = focusId && (edge.source === focusId || edge.target === focusId);
      const dimmed = focusId && !isFocus;
      const color = edgeColor(edge.kind, pal);
      const wRatio = Math.min(1, (edge.weight || 1) / maxWeight);
      const avgScale = (a.scale + b.scale) * 0.5;
      const depthFade = Math.max(0.28, Math.min(1, avgScale * 1.1));

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(a.sx, a.sy);
      const cpx = (a.sx + b.sx) / 2;
      const cpy = (a.sy + b.sy) / 2 - 14 * avgScale;
      ctx.quadraticCurveTo(cpx, cpy, b.sx, b.sy);
      ctx.strokeStyle = color;
      const alpha = isFocus ? 0.92 : edge.kind === 'collision' ? 0.85 : edge.active ? 0.58 : 0.22;
      ctx.globalAlpha = pairOp * depthFade * (dimmed ? alpha * 0.2 : alpha);
      ctx.lineWidth = Math.max(0.8, (edge.kind === 'collision' ? 2.8 : 1 + wRatio * 2.8) * avgScale);
      ctx.stroke();

      // Synaptic firing signal traveling along 3D axon
      if (!this.reducedMotion && (edge.active || edge.kind === 'collision') && !dimmed) {
        const t = ((now / Math.max(850, 1650 - wRatio * 650)) + (edge.id.length * 0.19)) % 1;
        const u = 1 - t;
        const px = u * u * a.sx + 2 * u * t * cpx + t * t * b.sx;
        const py = u * u * a.sy + 2 * u * t * cpy + t * t * b.sy;
        ctx.globalAlpha = pairOp * 0.95;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(px, py, Math.max(2, (2.6 + wRatio * 1.8) * avgScale), 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // 2. Draw 3D neurons (back-to-front)
    const labels = [];
    for (const p of projectedList) {
      const node = p.item.data;
      const isSel = node.id === this.selectedId || node.id === this.hoveredId;
      const depthFade = Math.max(0.38, Math.min(1, p.scale * 1.15));
      const dimmed = focusId && !isSel && !this.edges.some((e) => (e.source === focusId && e.target === node.id) || (e.target === focusId && e.source === node.id));

      ctx.save();
      ctx.globalAlpha = p.item.opacity * depthFade * (dimmed ? 0.26 : 1);

      if (node.kind === 'session') {
        const meta = providerMeta(node.provider);
        const pCol = phaseColor(node.phase, pal);

        // Activation halo
        if (node.active || isSel) {
          const haloR = p.radius + (4 + pulse * 5) * p.scale;
          const grad = ctx.createRadialGradient(p.sx, p.sy, p.radius * 0.5, p.sx, p.sy, haloR);
          grad.addColorStop(0, hexToRgba(pCol, 0.36));
          grad.addColorStop(1, hexToRgba(pCol, 0));
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(p.sx, p.sy, haloR, 0, Math.PI * 2);
          ctx.fill();
        }

        // Shading centered on the node, so nothing looks off behind the logo.
        const sphere = ctx.createRadialGradient(p.sx, p.sy, p.radius * 0.2, p.sx, p.sy, p.radius);
        sphere.addColorStop(0, pal.surfaceRaised);
        sphere.addColorStop(0.65, pal.surface);
        sphere.addColorStop(1, hexToRgba(meta.color, 0.35));

        ctx.beginPath();
        ctx.arc(p.sx, p.sy, p.radius, 0, Math.PI * 2);
        ctx.fillStyle = sphere;
        ctx.fill();
        ctx.lineWidth = (isSel ? 2.8 : 1.9) * p.scale;
        ctx.strokeStyle = isSel ? pal.text : meta.color;
        ctx.stroke();

        drawMascot(ctx, agentOf(node), p.sx, p.sy + p.radius * 0.08, p.radius * 1.05, { now: node.active && !this.reducedMotion ? performance.now() : null, color: pal.text, propColor: pal.muted });

        labels.push({ p, text: node.label, note: [modelLabel(node.model), phaseLabel(node.phase)].filter(Boolean).join(' · '), noteColor: node.active ? pCol : pal.muted, rank: isSel ? 0 : node.active ? 1 : 3 });
      } else if (node.kind === 'workspace') {
        ctx.beginPath();
        ctx.arc(p.sx, p.sy, p.radius, 0, Math.PI * 2);
        ctx.fillStyle = pal.surfaceRaised;
        ctx.fill();
        ctx.lineWidth = (isSel ? 2.5 : 1.6) * p.scale;
        ctx.strokeStyle = pal.accent;
        ctx.stroke();

        drawIcon(ctx, 'folder', p.sx, p.sy, p.radius * 1.15, pal.accent);
        labels.push({ p, text: node.label, rank: isSel ? 0 : 2 });
      } else {
        const isCmd = node.kind === 'command';
        const action = nodeAction({ ...node, background: isCmd && node.subtitle === 'background' }, this.ops.get(node.id));
        const col = node.collision ? pal.del : toneColor(action.tone, pal);
        if (node.collision) {
          ctx.beginPath();
          ctx.arc(p.sx, p.sy, p.radius + (4 + pulse * 6) * p.scale, 0, Math.PI * 2);
          ctx.strokeStyle = pal.del;
          ctx.lineWidth = 1.8 * p.scale;
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(p.sx, p.sy, p.radius, 0, Math.PI * 2);
        // Near enough to read, the neuron shows what was done; far away, its color.
        const roomy = p.radius >= 7;
        ctx.fillStyle = roomy ? pal.surface : col;
        ctx.fill();
        ctx.lineWidth = isSel ? 2 : 1.2;
        ctx.strokeStyle = isSel ? pal.text : col;
        ctx.stroke();
        if (roomy) drawIcon(ctx, action.icon, p.sx, p.sy, p.radius * 1.25, col);
        labels.push({ p, text: nodeName(node), rank: isSel || node.collision ? 0 : node.running ? 1 : 4 });
      }
      ctx.restore();
    }

    // 3. Names on top, the important and near ones first; one that would cover another is left out.
    const placed = [];
    ctx.save();
    ctx.textAlign = 'center';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 3;
    ctx.strokeStyle = pal.bg;
    labels.sort((a, b) => a.rank - b.rank || a.p.depth - b.p.depth);
    for (const { p, text, note, noteColor } of labels) {
      ctx.font = '600 11px "Segoe UI", system-ui, sans-serif';
      const shown = fitText(ctx, text, 180);
      const half = ctx.measureText(shown).width / 2 + 4;
      const top = p.sy + p.radius + 3;
      const box = { x0: p.sx - half, x1: p.sx + half, y0: top, y1: top + (note ? 28 : 15) };
      if (placed.some((o) => box.x0 < o.x1 && box.x1 > o.x0 && box.y0 < o.y1 && box.y1 > o.y0)) continue;
      placed.push(box);
      ctx.globalAlpha = p.item.opacity * (focusId && p.item.id !== focusId ? 0.5 : 1);
      ctx.fillStyle = pal.text;
      ctx.strokeText(shown, p.sx, top + 11);
      ctx.fillText(shown, p.sx, top + 11);
      if (note) {
        ctx.fillStyle = noteColor;
        ctx.strokeText(note, p.sx, top + 24);
        ctx.fillText(note, p.sx, top + 24);
      }
    }
    ctx.restore();

    // Interaction hint in the top-left corner of the free room
    ctx.save();
    ctx.fillStyle = pal.muted;
    ctx.font = '600 11px "JetBrains Mono", Consolas, monospace';
    ctx.textAlign = 'left';
    ctx.globalAlpha = 0.72;
    ctx.fillText(tr('views.dragHint'), this.inset.left + 14, (this.inset.top || 0) + 22);
    ctx.restore();
  }

  drawLayerPlane(ctx, layer, cx, cy, fov, camDist, pal) {
    const h = 190;
    const d = 175;
    const corners = [
      { x: layer.x, y: -h, z: -d },
      { x: layer.x, y: -h, z: d },
      { x: layer.x, y: h, z: d },
      { x: layer.x, y: h, z: -d },
    ].map((pt) => {
      const r = rotate3D(pt.x, pt.y, pt.z, this.yaw, this.pitch);
      return project3D(r.x, r.y, r.z, cx, cy, fov, camDist);
    });
    if (corners.some((c) => !c)) return;

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(corners[0].sx, corners[0].sy);
    for (let i = 1; i < corners.length; i += 1) ctx.lineTo(corners[i].sx, corners[i].sy);
    ctx.closePath();
    ctx.fillStyle = hexToRgba(layer.color, pal.isLight ? 0.045 : 0.035);
    ctx.fill();
    ctx.strokeStyle = hexToRgba(layer.color, 0.22);
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.stroke();

    const topMidX = (corners[0].sx + corners[1].sx) / 2;
    const topMidY = (corners[0].sy + corners[1].sy) / 2 - 8;
    ctx.setLineDash([]);
    ctx.fillStyle = layer.color;
    ctx.globalAlpha = 0.78;
    ctx.font = '700 11px "JetBrains Mono", Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.fillText(layer.label, topMidX, topMidY);
    ctx.restore();
  }
}
