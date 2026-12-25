/**
 * Vista 2: Radar Orbital — Animated Polar Tactical Radar (Canvas 2D).
 * Rotating phosphor sweep beam, concentric recency orbits, workspace hubs,
 * orbiting agent satellites, and sonar file/command blips that flare on sweep pass.
 * Respects theme tokens (`DESIGN.md`) and `prefers-reduced-motion` (`DSN-00.6`).
 */
import { phaseLabel, providerMeta } from './radar-graph.js';

function hashAngle(str) {
  let h = 2166136261;
  const s = String(str || '');
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 3600) / 3600 * Math.PI * 2;
}

function truncate(str, max) {
  const s = String(str || '');
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

function angleDiff(a, b) {
  let d = (a - b) % (Math.PI * 2);
  if (d < 0) d += Math.PI * 2;
  return d;
}

export class RadarOrbitalCanvas {
  constructor(canvas, { onSelectNode, onHoverNode }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSelectNode = onSelectNode;
    this.onHoverNode = onHoverNode;

    this.nodes = [];
    this.edges = [];
    this.placed = new Map();
    this.selectedId = null;
    this.hoveredId = null;
    this.zoom = 1;
    this.visible = false;
    this.rafId = null;
    this.reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches || false;

    this.bindEvents();
    this.resize();
  }

  bindEvents() {
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.canvas.parentElement || this.canvas);

    this.canvas.addEventListener('pointermove', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const hit = this.hitTest(sx, sy);
      const nextId = hit ? hit.id : null;
      if (nextId !== this.hoveredId) {
        this.hoveredId = nextId;
        this.canvas.style.cursor = hit ? 'pointer' : 'default';
        if (this.reducedMotion) this.draw(performance.now());
      }
      this.onHoverNode?.(hit, sx, sy);
    });

    this.canvas.addEventListener('pointerleave', () => {
      this.hoveredId = null;
      this.onHoverNode?.(null, 0, 0);
    });

    this.canvas.addEventListener('click', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const hit = this.hitTest(e.clientX - rect.left, e.clientY - rect.top);
      this.selectedId = hit ? hit.id : null;
      this.onSelectNode?.(hit || null);
      if (this.reducedMotion) this.draw(performance.now());
    });

    this.canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.zoom = Math.min(1.8, Math.max(0.65, this.zoom * (e.deltaY < 0 ? 1.08 : 0.92)));
      if (this.reducedMotion) this.draw(performance.now());
    }, { passive: false });
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(rect.width * dpr);
    this.canvas.height = Math.round(rect.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.draw(performance.now());
  }

  setVisible(isVisible) {
    this.visible = isVisible;
    if (isVisible) {
      this.resize();
      this.startLoop();
    } else if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  startLoop() {
    if (this.rafId || !this.visible) return;
    const tick = (now) => {
      if (!this.visible) {
        this.rafId = null;
        return;
      }
      this.draw(now);
      if (!this.reducedMotion) {
        this.rafId = requestAnimationFrame(tick);
      } else {
        this.rafId = null;
      }
    };
    this.rafId = requestAnimationFrame(tick);
  }

  setData(snapshot) {
    this.nodes = snapshot?.nodes || [];
    this.edges = snapshot?.edges || [];
    this.draw(performance.now());
  }

  zoomBy(factor) {
    this.zoom = Math.min(1.8, Math.max(0.65, this.zoom * factor));
    this.draw(performance.now());
  }

  fitToView() {
    this.zoom = 1;
    this.draw(performance.now());
  }

  focusNode(nodeId) {
    this.selectedId = nodeId;
    this.draw(performance.now());
  }

  readThemePalette() {
    const cs = getComputedStyle(document.documentElement);
    return {
      bg: cs.getPropertyValue('--bg-deep').trim() || '#07080d',
      surface: cs.getPropertyValue('--surface').trim() || '#16192b',
      text: cs.getPropertyValue('--text').trim() || '#f5f7fc',
      muted: cs.getPropertyValue('--muted').trim() || '#929cb8',
      accent: cs.getPropertyValue('--accent').trim() || '#60a5fa',
      read: cs.getPropertyValue('--info').trim() || '#38bdf8',
      write: cs.getPropertyValue('--diff-add').trim() || '#34d399',
      del: cs.getPropertyValue('--diff-del').trim() || '#f87171',
      exec: cs.getPropertyValue('--warning').trim() || '#fbbf24',
    };
  }

  hitTest(sx, sy) {
    for (let i = this.nodes.length - 1; i >= 0; i -= 1) {
      const n = this.nodes[i];
      const p = this.placed.get(n.id);
      if (!p) continue;
      if (Math.hypot(sx - p.x, sy - p.y) <= p.hitRadius) return n;
    }
    return null;
  }

  draw(now) {
    const ctx = this.ctx;
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const pal = this.readThemePalette();

    const cx = rect.width / 2;
    const cy = rect.height / 2;
    const maxR = Math.min(rect.width, rect.height) * 0.44 * this.zoom;

    ctx.clearRect(0, 0, rect.width, rect.height);
    ctx.fillStyle = pal.bg;
    ctx.fillRect(0, 0, rect.width, rect.height);

    // Subtle radial tactical glow
    const bgGrad = ctx.createRadialGradient(cx, cy, 10, cx, cy, maxR * 1.15);
    bgGrad.addColorStop(0, 'rgba(56, 189, 248, 0.08)');
    bgGrad.addColorStop(0.6, 'rgba(96, 165, 250, 0.03)');
    bgGrad.addColorStop(1, 'rgba(7, 8, 13, 0)');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, rect.width, rect.height);

    // Concentric tactical sonar rings
    const rings = [
      { frac: 0.28, label: 'CORE · WORKSPACES' },
      { frac: 0.62, label: 'ORBITA · AGENTES EN VIVO' },
      { frac: 0.94, label: 'PERÍMETRO · ARCHIVOS & COMANDOS' },
    ];
    ctx.save();
    for (const ring of rings) {
      const r = maxR * ring.frac;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(146, 156, 184, 0.18)';
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = 'rgba(146, 156, 184, 0.45)';
      ctx.font = '600 9.5px "JetBrains Mono", Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.fillText(ring.label, cx, cy - r + 13);
    }

    // Crosshairs & degree ticks
    ctx.strokeStyle = 'rgba(146, 156, 184, 0.12)';
    ctx.beginPath();
    ctx.moveTo(cx - maxR, cy);
    ctx.lineTo(cx + maxR, cy);
    ctx.moveTo(cx, cy - maxR);
    ctx.lineTo(cx, cy + maxR);
    ctx.stroke();

    for (let deg = 0; deg < 360; deg += 30) {
      const rad = (deg * Math.PI) / 180;
      const r0 = maxR * 0.96;
      const r1 = maxR * 1.01;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(rad) * r0, cy + Math.sin(rad) * r0);
      ctx.lineTo(cx + Math.cos(rad) * r1, cy + Math.sin(rad) * r1);
      ctx.strokeStyle = deg % 90 === 0 ? 'rgba(96, 165, 250, 0.45)' : 'rgba(146, 156, 184, 0.22)';
      ctx.stroke();
    }
    ctx.restore();

    // Rotating phosphor radar sweep beam
    const sweepAngle = this.reducedMotion ? -Math.PI / 4 : ((now / 4200) * Math.PI * 2) % (Math.PI * 2);
    if (!this.reducedMotion) {
      const slices = 22;
      const trailSpan = 0.65;
      for (let i = 0; i < slices; i += 1) {
        const a0 = sweepAngle - (i / slices) * trailSpan;
        const a1 = sweepAngle - ((i + 1) / slices) * trailSpan;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.arc(cx, cy, maxR * 0.98, a1, a0);
        ctx.closePath();
        const alpha = (1 - i / slices) * 0.13;
        ctx.fillStyle = `rgba(56, 189, 248, ${alpha.toFixed(4)})`;
        ctx.fill();
      }
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.cos(sweepAngle) * maxR * 0.98, cy + Math.sin(sweepAngle) * maxR * 0.98);
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.72)';
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }

    // Compute orbital positions
    const workspaces = this.nodes.filter((n) => n.kind === 'workspace');
    const sessions = this.nodes.filter((n) => n.kind === 'session');
    const leaves = this.nodes.filter((n) => n.kind === 'file' || n.kind === 'command');
    const orbitDrift = this.reducedMotion ? 0 : now / 36000;

    this.placed.clear();
    workspaces.forEach((ws, idx) => {
      const r = workspaces.length === 1 ? 0 : maxR * 0.24;
      const ang = (idx / Math.max(1, workspaces.length)) * Math.PI * 2 - Math.PI / 2;
      this.placed.set(ws.id, {
        x: cx + Math.cos(ang) * r,
        y: cy + Math.sin(ang) * r,
        angle: ang,
        hitRadius: 24,
      });
    });

    sessions.forEach((s, idx) => {
      const baseAngle = (idx / Math.max(1, sessions.length)) * Math.PI * 2 - Math.PI / 2;
      const ang = baseAngle + (s.active ? orbitDrift : 0);
      const r = maxR * (s.active ? 0.56 : 0.68);
      this.placed.set(s.id, {
        x: cx + Math.cos(ang) * r,
        y: cy + Math.sin(ang) * r,
        angle: ang,
        hitRadius: 26,
      });
    });

    // Map each leaf near its parent session angle
    const parentByLeaf = new Map();
    for (const e of this.edges) {
      if (e.kind !== 'belongs_to' && !parentByLeaf.has(e.target)) {
        parentByLeaf.set(e.target, e.source);
      }
    }
    const leavesPerParent = new Map();
    for (const leaf of leaves) {
      const pid = parentByLeaf.get(leaf.id) || '__root__';
      if (!leavesPerParent.has(pid)) leavesPerParent.set(pid, []);
      leavesPerParent.get(pid).push(leaf);
    }

    for (const [pid, group] of leavesPerParent.entries()) {
      const pPos = this.placed.get(pid);
      const centerAngle = pPos ? pPos.angle : hashAngle(pid);
      const spread = Math.min(Math.PI * 0.42, Math.max(0.18, group.length * 0.08));
      group.forEach((leaf, idx) => {
        const frac = group.length === 1 ? 0 : (idx / (group.length - 1)) - 0.5;
        const ang = centerAngle + frac * spread;
        const ringJitter = (idx % 3) * 0.055;
        const r = maxR * (0.83 + ringJitter);
        this.placed.set(leaf.id, {
          x: cx + Math.cos(ang) * r,
          y: cy + Math.sin(ang) * r,
          angle: ang,
          hitRadius: 14,
        });
      });
    }

    // Draw laser vectors (edges)
    for (const edge of this.edges) {
      const a = this.placed.get(edge.source);
      const b = this.placed.get(edge.target);
      if (!a || !b) continue;
      const isFocus = this.selectedId && (edge.source === this.selectedId || edge.target === this.selectedId);
      const color = edge.kind === 'collision'
        ? pal.del
        : edge.kind === 'edit' || edge.kind === 'write'
          ? pal.write
          : edge.kind === 'exec'
            ? pal.exec
            : pal.read;
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.strokeStyle = color;
      ctx.globalAlpha = isFocus ? 0.9 : edge.kind === 'collision' ? 0.8 : edge.active ? 0.42 : 0.16;
      ctx.lineWidth = edge.kind === 'collision' ? 2.2 : isFocus ? 2 : 1;
      ctx.stroke();
      ctx.restore();
    }

    const pulse = this.reducedMotion ? 0.5 : (Math.sin(now / 360) + 1) / 2;

    // Draw Workspace hubs
    for (const ws of workspaces) {
      const p = this.placed.get(ws.id);
      if (!p) continue;
      const sel = ws.id === this.selectedId || ws.id === this.hoveredId;
      ctx.save();
      ctx.beginPath();
      ctx.arc(p.x, p.y, 18, 0, Math.PI * 2);
      ctx.fillStyle = pal.surface;
      ctx.fill();
      ctx.lineWidth = sel ? 2.4 : 1.5;
      ctx.strokeStyle = pal.accent;
      ctx.stroke();

      ctx.fillStyle = pal.accent;
      ctx.font = '700 9px "JetBrains Mono", Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.fillText('WS', p.x, p.y + 3);

      ctx.fillStyle = pal.text;
      ctx.font = '600 11px "Segoe UI", system-ui, sans-serif';
      ctx.fillText(truncate(ws.label, 18), p.x, p.y + 31);
      ctx.restore();
    }

    // Draw Agent Satellites
    for (const s of sessions) {
      const p = this.placed.get(s.id);
      if (!p) continue;
      const meta = providerMeta(s.provider);
      const sel = s.id === this.selectedId || s.id === this.hoveredId;
      const sweepProx = Math.max(0, 1 - angleDiff(sweepAngle, p.angle) / 0.55);

      ctx.save();
      // Active ion ring
      if (s.active || sweepProx > 0.1) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 20 + pulse * 6 + sweepProx * 6, 0, Math.PI * 2);
        ctx.strokeStyle = meta.color;
        ctx.globalAlpha = 0.2 + pulse * 0.25 + sweepProx * 0.35;
        ctx.lineWidth = 1.8;
        ctx.stroke();
      }

      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 18, 0, Math.PI * 2);
      ctx.fillStyle = pal.surface;
      ctx.fill();
      ctx.lineWidth = sel ? 2.8 : 2;
      ctx.strokeStyle = sel ? pal.text : meta.color;
      ctx.stroke();

      ctx.fillStyle = meta.color;
      ctx.font = '700 11.5px "JetBrains Mono", Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.fillText(meta.emblem, p.x, p.y + 4);

      // Phase & session label
      ctx.fillStyle = pal.text;
      ctx.font = '600 11px "Segoe UI", system-ui, sans-serif';
      ctx.fillText(truncate(s.label, 18), p.x, p.y + 32);
      ctx.fillStyle = s.active ? meta.color : pal.muted;
      ctx.font = '700 9.5px "JetBrains Mono", Consolas, monospace';
      ctx.fillText(`${s.active ? '● ' : '○ '}${phaseLabel(s.phase)}`, p.x, p.y + 44);
      ctx.restore();
    }

    // Draw File & Command Sonar Blips
    for (const leaf of leaves) {
      const p = this.placed.get(leaf.id);
      if (!p) continue;
      const isCmd = leaf.kind === 'command';
      const sel = leaf.id === this.selectedId || leaf.id === this.hoveredId;
      const flare = this.reducedMotion ? 0.3 : Math.max(0, 1 - angleDiff(sweepAngle, p.angle) / 0.7);
      const color = leaf.collision
        ? pal.del
        : isCmd
          ? pal.exec
          : leaf.heat > 0.65
            ? pal.write
            : pal.read;

      ctx.save();
      if (flare > 0.05 || leaf.collision) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 7 + (leaf.collision ? pulse * 9 : flare * 11), 0, Math.PI * 2);
        ctx.strokeStyle = color;
        ctx.globalAlpha = leaf.collision ? 0.45 + pulse * 0.45 : flare * 0.65;
        ctx.lineWidth = leaf.collision ? 2 : 1.4;
        ctx.stroke();
      }

      ctx.globalAlpha = 0.85 + flare * 0.15;
      ctx.beginPath();
      ctx.arc(p.x, p.y, sel ? 7.5 : leaf.collision ? 6.5 : 5, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      if (sel) {
        ctx.strokeStyle = pal.text;
        ctx.lineWidth = 2;
        ctx.stroke();
      }

      // Show blip label when selected, hovered, collided, or swept
      if (sel || leaf.collision || flare > 0.55 || leaves.length <= 16) {
        ctx.fillStyle = pal.text;
        ctx.globalAlpha = sel || leaf.collision ? 1 : Math.max(0.65, flare);
        ctx.font = '500 10.5px "JetBrains Mono", Consolas, monospace';
        ctx.textAlign = p.x >= cx ? 'left' : 'right';
        ctx.fillText(truncate(leaf.label, 22), p.x + (p.x >= cx ? 11 : -11), p.y + 3);
      }
      ctx.restore();
    }
  }
}
