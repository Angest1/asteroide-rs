/**
 * Interactive High-Tech Live Telemetry Graph Renderer (Canvas 2D).
 * Layered organic topology: Workspaces -> Agent Sessions -> Touched Files & Commands.
 * Respects theme tokens (`DESIGN.md`), WCAG contrast (`DSN-00.5`), and `prefers-reduced-motion` (`DSN-00.6`).
 */

const PROVIDER_META = {
  claude: { color: '#fb923c', emblem: 'CL', label: 'Claude Code' },
  codex: { color: '#34d399', emblem: 'CX', label: 'Codex' },
  antigravity: { color: '#38bdf8', emblem: 'AG', label: 'Antigravity' },
  gemini_cli: { color: '#38bdf8', emblem: 'GM', label: 'Gemini CLI' },
  copilot: { color: '#60a5fa', emblem: 'CP', label: 'Copilot' },
  cursor: { color: '#f472b6', emblem: 'CR', label: 'Cursor' },
  opencode: { color: '#c084fc', emblem: 'OC', label: 'OpenCode' },
  orchestrator: { color: '#a855f7', emblem: 'OR', label: 'AsteroIDE' },
};

const PHASE_LABEL = {
  thinking: 'THINKING',
  exploring: 'EXPLORING',
  planning: 'PLANNING',
  editing: 'EDITING',
  running_command: 'RUNNING',
  reviewing: 'REVIEWING',
  waiting_input: 'WAITING',
  idle: 'IDLE',
  error: 'ERROR',
};

export function providerMeta(provider) {
  return PROVIDER_META[provider] || { color: '#60a5fa', emblem: 'AI', label: String(provider || 'Agent') };
}

export function phaseLabel(phase) {
  return PHASE_LABEL[phase] || 'IDLE';
}

export class RadarGraphCanvas {
  constructor(canvas, { onSelectNode, onHoverNode }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSelectNode = onSelectNode;
    this.onHoverNode = onHoverNode;

    this.nodes = [];
    this.edges = [];
    this.positions = new Map();
    this.selectedId = null;
    this.hoveredId = null;

    this.cam = { x: 0, y: 0, zoom: 1 };
    this.dragging = false;
    this.dragMoved = false;
    this.dragStart = { x: 0, y: 0 };
    this.camStart = { x: 0, y: 0 };

    this.rafId = null;
    this.visible = false;
    this.reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches || false;

    this.bindEvents();
    this.resize();
  }

  bindEvents() {
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.canvas.parentElement || this.canvas);

    this.canvas.addEventListener('pointerdown', (e) => {
      this.dragging = true;
      this.dragMoved = false;
      this.dragStart = { x: e.clientX, y: e.clientY };
      this.camStart = { x: this.cam.x, y: this.cam.y };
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
        this.cam.x = this.camStart.x + dx;
        this.cam.y = this.camStart.y + dy;
        this.draw(performance.now());
        return;
      }

      const hit = this.hitTest(sx, sy);
      const nextHover = hit ? hit.id : null;
      if (nextHover !== this.hoveredId) {
        this.hoveredId = nextHover;
        this.canvas.style.cursor = hit ? 'pointer' : 'grab';
        this.draw(performance.now());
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
        this.draw(performance.now());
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
    const prevZoom = this.cam.zoom;
    const nextZoom = Math.min(2.6, Math.max(0.32, prevZoom * factor));
    const wx = (screenX - this.cam.x) / prevZoom;
    const wy = (screenY - this.cam.y) / prevZoom;
    this.cam.zoom = nextZoom;
    this.cam.x = screenX - wx * nextZoom;
    this.cam.y = screenY - wy * nextZoom;
    this.draw(performance.now());
  }

  zoomBy(factor) {
    const rect = this.canvas.getBoundingClientRect();
    this.zoomAround(rect.width / 2, rect.height / 2, factor);
  }

  fitToView() {
    if (!this.positions.size) return;
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const pos of this.positions.values()) {
      minX = Math.min(minX, pos.x - 110);
      maxX = Math.max(maxX, pos.x + 110);
      minY = Math.min(minY, pos.y - 60);
      maxY = Math.max(maxY, pos.y + 60);
    }
    const spanX = Math.max(240, maxX - minX);
    const spanY = Math.max(200, maxY - minY);
    const zoom = Math.min(1.15, Math.max(0.38, Math.min((rect.width - 80) / spanX, (rect.height - 80) / spanY)));
    this.cam.zoom = zoom;
    this.cam.x = rect.width / 2 - ((minX + maxX) / 2) * zoom;
    this.cam.y = rect.height / 2 - ((minY + maxY) / 2) * zoom;
    this.draw(performance.now());
  }

  focusNode(nodeId) {
    const pos = this.positions.get(nodeId);
    if (!pos) return;
    const rect = this.canvas.getBoundingClientRect();
    this.selectedId = nodeId;
    this.cam.zoom = Math.max(this.cam.zoom, 1.0);
    this.cam.x = rect.width / 2 - pos.x * this.cam.zoom;
    this.cam.y = rect.height / 2 - pos.y * this.cam.zoom;
    this.draw(performance.now());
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

  setData(snapshot, autoFit = false) {
    this.nodes = snapshot?.nodes || [];
    this.edges = snapshot?.edges || [];
    this.computeLayout();
    if (autoFit) this.fitToView();
    else this.draw(performance.now());
  }

  /**
   * Layered organic column topology:
   * Col 0: Workspaces | Col 1: Agent Sessions | Col 2: Touched Files & Commands
   */
  computeLayout() {
    const workspaces = this.nodes.filter((n) => n.kind === 'workspace');
    const sessions = this.nodes.filter((n) => n.kind === 'session');
    const leaves = this.nodes.filter((n) => n.kind === 'file' || n.kind === 'command');

    const nextPos = new Map();
    const sessionsByWs = new Map();
    for (const s of sessions) {
      const wsKey = `ws:${s.workspacePath || 'Unassigned Workspace'}`;
      if (!sessionsByWs.has(wsKey)) sessionsByWs.set(wsKey, []);
      sessionsByWs.get(wsKey).push(s);
    }

    const leavesBySess = new Map();
    const sharedLeaves = [];
    const edgeParents = new Map();
    for (const e of this.edges) {
      if (e.kind === 'belongs_to') continue;
      if (!edgeParents.has(e.target)) edgeParents.set(e.target, new Set());
      edgeParents.get(e.target).add(e.source);
    }
    for (const leaf of leaves) {
      const parents = [...(edgeParents.get(leaf.id) || [])];
      if (parents.length === 1) {
        if (!leavesBySess.has(parents[0])) leavesBySess.set(parents[0], []);
        leavesBySess.get(parents[0]).push(leaf);
      } else {
        sharedLeaves.push({ leaf, parents });
      }
    }

    let cursorY = 0;
    const COL_WS = 0;
    const COL_SESS = 330;
    const COL_LEAF = 710;

    for (const ws of workspaces) {
      const wsSessions = sessionsByWs.get(ws.id) || [];
      const wsStartY = cursorY;

      for (const sess of wsSessions) {
        const sessLeaves = leavesBySess.get(sess.id) || [];
        const sessStartY = cursorY;
        const leafCount = Math.max(1, sessLeaves.length);

        sessLeaves.forEach((leaf, idx) => {
          const colOffset = Math.floor(idx / 10) * 230;
          const row = idx % 10;
          nextPos.set(leaf.id, {
            x: COL_LEAF + colOffset,
            y: sessStartY + row * 48,
            radius: 18,
          });
        });

        const rowsUsed = Math.min(leafCount, 10);
        const sessHeight = Math.max(82, rowsUsed * 48);
        nextPos.set(sess.id, {
          x: COL_SESS,
          y: sessStartY + (sessHeight - 48) / 2,
          radius: 28,
        });
        cursorY += sessHeight + 34;
      }

      const wsEndY = Math.max(wsStartY + 80, cursorY - 34);
      nextPos.set(ws.id, {
        x: COL_WS,
        y: (wsStartY + wsEndY) / 2,
        radius: 30,
      });
      cursorY += 46;
    }

    // Place shared / collided files between their parent sessions so collision links are unmistakably clear
    sharedLeaves.forEach(({ leaf, parents }, idx) => {
      const ys = parents.map((pid) => nextPos.get(pid)?.y).filter((v) => typeof v === 'number');
      const avgY = ys.length ? ys.reduce((a, b) => a + b, 0) / ys.length : idx * 54;
      nextPos.set(leaf.id, {
        x: COL_LEAF - 55 + (idx % 2) * 32,
        y: avgY + (idx % 3 - 1) * 40,
        radius: leaf.collision ? 22 : 18,
      });
    });

    this.positions = nextPos;
  }

  screenToWorld(sx, sy) {
    return {
      x: (sx - this.cam.x) / this.cam.zoom,
      y: (sy - this.cam.y) / this.cam.zoom,
    };
  }

  hitTest(sx, sy) {
    const { x, y } = this.screenToWorld(sx, sy);
    for (let i = this.nodes.length - 1; i >= 0; i -= 1) {
      const n = this.nodes[i];
      const p = this.positions.get(n.id);
      if (!p) continue;
      if (n.kind === 'workspace') {
        if (Math.abs(x - p.x) <= 95 && Math.abs(y - p.y) <= 28) return n;
      } else if (n.kind === 'session') {
        if (Math.abs(x - p.x) <= 112 && Math.abs(y - p.y) <= 32) return n;
      } else if (Math.abs(x - p.x) <= 98 && Math.abs(y - p.y) <= 18) {
        return n;
      }
    }
    return null;
  }

  readThemePalette() {
    const cs = getComputedStyle(document.documentElement);
    return {
      bg: cs.getPropertyValue('--bg-deep').trim() || '#07080d',
      surface: cs.getPropertyValue('--surface').trim() || '#16192b',
      surfaceRaised: cs.getPropertyValue('--surface-raised').trim() || '#1d2138',
      border: cs.getPropertyValue('--border-light').trim() || '#2f3558',
      text: cs.getPropertyValue('--text').trim() || '#f5f7fc',
      muted: cs.getPropertyValue('--muted').trim() || '#929cb8',
      accent: cs.getPropertyValue('--accent').trim() || '#60a5fa',
      read: cs.getPropertyValue('--info').trim() || '#38bdf8',
      write: cs.getPropertyValue('--diff-add').trim() || '#34d399',
      del: cs.getPropertyValue('--diff-del').trim() || '#f87171',
      exec: cs.getPropertyValue('--warning').trim() || '#fbbf24',
    };
  }

  draw(now) {
    const ctx = this.ctx;
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const pal = this.readThemePalette();

    ctx.clearRect(0, 0, rect.width, rect.height);
    ctx.fillStyle = pal.bg;
    ctx.fillRect(0, 0, rect.width, rect.height);

    // Subtle telemetry dot grid
    const gridGap = 32 * this.cam.zoom;
    if (gridGap >= 14) {
      ctx.fillStyle = 'rgba(146, 156, 184, 0.14)';
      const ox = ((this.cam.x % gridGap) + gridGap) % gridGap;
      const oy = ((this.cam.y % gridGap) + gridGap) % gridGap;
      for (let gx = ox; gx < rect.width; gx += gridGap) {
        for (let gy = oy; gy < rect.height; gy += gridGap) {
          ctx.fillRect(gx, gy, 1.5, 1.5);
        }
      }
    }

    ctx.save();
    ctx.translate(this.cam.x, this.cam.y);
    ctx.scale(this.cam.zoom, this.cam.zoom);

    const pulse = this.reducedMotion ? 0.5 : (Math.sin(now / 380) + 1) / 2;

    // 1. Draw curved edges & animated flow packets
    for (const edge of this.edges) {
      const a = this.positions.get(edge.source);
      const b = this.positions.get(edge.target);
      if (!a || !b) continue;

      const isSelectedLink = this.selectedId && (edge.source === this.selectedId || edge.target === this.selectedId);
      const color = edge.kind === 'collision'
        ? pal.del
        : edge.kind === 'edit' || edge.kind === 'write'
          ? pal.write
          : edge.kind === 'exec'
            ? pal.exec
            : edge.kind === 'delete'
              ? pal.del
              : edge.kind === 'read' || edge.kind === 'search'
                ? pal.read
                : pal.border;

      const midX = (a.x + b.x) / 2;
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.bezierCurveTo(midX, a.y, midX, b.y, b.x, b.y);
      ctx.strokeStyle = color;
      ctx.globalAlpha = isSelectedLink ? 0.95 : edge.active ? 0.72 : edge.kind === 'collision' ? 0.85 : 0.34;
      ctx.lineWidth = edge.kind === 'collision' ? 2.6 : isSelectedLink ? 2.4 : Math.min(3, 1.1 + Math.log2(edge.weight + 1) * 0.5);
      if (edge.kind === 'read' || edge.kind === 'search') ctx.setLineDash([5, 5]);
      else if (edge.kind === 'delete') ctx.setLineDash([2, 4]);
      ctx.stroke();

      // Animated data packet on active or collided edges
      if (!this.reducedMotion && (edge.active || edge.kind === 'collision')) {
        const t = ((now / (edge.kind === 'collision' ? 950 : 1400)) + (edge.id.length * 0.17)) % 1;
        const pt = evalBezier(a.x, a.y, midX, a.y, midX, b.y, b.x, b.y, t);
        ctx.setLineDash([]);
        ctx.globalAlpha = 0.95;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, edge.kind === 'collision' ? 4.2 : 3.2, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // 2. Draw nodes
    for (const node of this.nodes) {
      const pos = this.positions.get(node.id);
      if (!pos) continue;
      const isSelected = node.id === this.selectedId;
      const isHovered = node.id === this.hoveredId;

      if (node.kind === 'workspace') {
        this.drawWorkspaceNode(ctx, node, pos, pal, isSelected, isHovered);
      } else if (node.kind === 'session') {
        this.drawSessionNode(ctx, node, pos, pal, pulse, isSelected, isHovered);
      } else {
        this.drawLeafNode(ctx, node, pos, pal, pulse, isSelected, isHovered);
      }
    }

    ctx.restore();
  }

  drawWorkspaceNode(ctx, node, pos, pal, isSelected, isHovered) {
    const w = 186;
    const h = 54;
    const x = pos.x - w / 2;
    const y = pos.y - h / 2;
    ctx.save();
    roundRect(ctx, x, y, w, h, 12);
    ctx.fillStyle = pal.surfaceRaised;
    ctx.fill();
    ctx.lineWidth = isSelected ? 2.4 : isHovered ? 1.8 : 1.2;
    ctx.strokeStyle = isSelected ? pal.accent : node.active ? pal.accent : pal.border;
    ctx.stroke();

    ctx.fillStyle = pal.accent;
    ctx.font = '700 10px "JetBrains Mono", Consolas, monospace';
    ctx.fillText('WORKSPACE', x + 12, y + 18);

    ctx.fillStyle = pal.text;
    ctx.font = '600 13px "Segoe UI", system-ui, sans-serif';
    ctx.fillText(truncate(node.label, 21), x + 12, y + 37);
    ctx.restore();
  }

  drawSessionNode(ctx, node, pos, pal, pulse, isSelected, isHovered) {
    const meta = providerMeta(node.provider);
    const w = 224;
    const h = 62;
    const x = pos.x - w / 2;
    const y = pos.y - h / 2;

    ctx.save();
    if (node.active) {
      ctx.save();
      roundRect(ctx, x - 4 - pulse * 4, y - 4 - pulse * 4, w + 8 + pulse * 8, h + 8 + pulse * 8, 16);
      ctx.strokeStyle = meta.color;
      ctx.globalAlpha = 0.25 + pulse * 0.35;
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.restore();
    }

    roundRect(ctx, x, y, w, h, 13);
    ctx.fillStyle = pal.surface;
    ctx.fill();
    ctx.lineWidth = isSelected ? 2.5 : isHovered ? 2 : 1.4;
    ctx.strokeStyle = isSelected ? pal.text : meta.color;
    ctx.stroke();

    // Emblem badge
    roundRect(ctx, x + 10, y + 12, 34, 34, 9);
    ctx.fillStyle = `${meta.color}28`;
    ctx.fill();
    ctx.strokeStyle = meta.color;
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.fillStyle = meta.color;
    ctx.font = '700 12px "JetBrains Mono", Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.fillText(meta.emblem, x + 27, y + 33);
    ctx.textAlign = 'left';

    // Title + phase badge
    ctx.fillStyle = pal.text;
    ctx.font = '600 12.5px "Segoe UI", system-ui, sans-serif';
    ctx.fillText(truncate(node.label, 20), x + 52, y + 25);

    const pText = phaseLabel(node.phase);
    ctx.fillStyle = node.active ? meta.color : pal.muted;
    ctx.font = '700 10px "JetBrains Mono", Consolas, monospace';
    ctx.fillText(`${node.active ? '● ' : '○ '}${pText} · ${truncate(node.subtitle || meta.label, 14)}`, x + 52, y + 44);
    ctx.restore();
  }

  drawLeafNode(ctx, node, pos, pal, pulse, isSelected, isHovered) {
    const isCmd = node.kind === 'command';
    const w = 196;
    const h = 34;
    const x = pos.x - w / 2;
    const y = pos.y - h / 2;
    const accent = node.collision
      ? pal.del
      : isCmd
        ? pal.exec
        : node.heat > 0.65
          ? pal.write
          : pal.read;

    ctx.save();
    if (node.collision) {
      ctx.save();
      roundRect(ctx, x - 4 - pulse * 4, y - 4 - pulse * 4, w + 8 + pulse * 8, h + 8 + pulse * 8, 12);
      ctx.strokeStyle = pal.del;
      ctx.globalAlpha = 0.4 + pulse * 0.45;
      ctx.lineWidth = 2.2;
      ctx.stroke();
      ctx.restore();
    }

    roundRect(ctx, x, y, w, h, 9);
    ctx.fillStyle = node.collision ? 'rgba(248, 113, 113, 0.16)' : pal.surface;
    ctx.fill();
    ctx.lineWidth = isSelected ? 2.2 : isHovered || node.collision ? 1.8 : 1;
    ctx.strokeStyle = isSelected ? pal.text : accent;
    ctx.stroke();

    ctx.fillStyle = accent;
    ctx.font = '700 10.5px "JetBrains Mono", Consolas, monospace';
    ctx.fillText(node.collision ? '⚠' : isCmd ? '$_' : '◈', x + 9, y + 21);

    ctx.fillStyle = pal.text;
    ctx.font = '500 11.5px "JetBrains Mono", Consolas, monospace';
    ctx.fillText(truncate(node.label, 22), x + 28, y + 21);
    ctx.restore();
  }
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function evalBezier(x0, y0, x1, y1, x2, y2, x3, y3, t) {
  const u = 1 - t;
  return {
    x: u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3,
    y: u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3,
  };
}

function truncate(str, max) {
  const s = String(str || '');
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}
