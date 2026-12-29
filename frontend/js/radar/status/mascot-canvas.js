/** The character of an agent on a canvas: same logo, accessory, object and moves as `mascot.js`. */
import { drawLogo } from '../../brand-logos.js';
import { traitOf, TRAIT_ART } from './agent-traits.js';
import { mascotPhase, PROP } from './mascot.js';

/** Measures of the character of the DOM, whose logo has 38 px. */
const LOGO = 38;
const TOP = { claude: 8, copilot: 4, opencode: 3, orchestrator: 7, antigravity: 2 };
const PIXEL = 2;
const art = new Map();

/** Pixel art drawn once, one pixel each; enlarged without smoothing it keeps its edges. */
function sprite(key, rows, colours) {
  let canvas = art.get(key);
  if (canvas) return canvas;
  canvas = document.createElement('canvas');
  canvas.width = Math.max(...rows.map((r) => r.length));
  canvas.height = rows.length;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  rows.forEach((row, y) => [...row].forEach((c, x) => {
    if (c === '.') return;
    ctx.fillStyle = colours[c];
    ctx.fillRect(x, y, 1, 1);
  }));
  art.set(key, canvas);
  return canvas;
}

/** 0 → 1 → 0, easing at both ends: a CSS `ease-in-out infinite alternate` of `ms` each way. */
const swing = (now, ms) => (1 - Math.cos((now / ms) * Math.PI)) / 2;
const between = (a, b, t) => a + (b - a) * t;

/** Move of the body in each phase: `x, y, turn` (degrees), `sx, sy`. */
export function pose(phase, now) {
  const still = { x: 0, y: 0, turn: 0, sx: 1, sy: 1 };
  if (now === null) return still;
  if (phase === 'thinking') return { ...still, turn: between(-6, 6, swing(now, 2200)) };
  if (phase === 'exploring' || phase === 'reviewing') {
    const t = swing(now, 1800);
    return { ...still, x: between(-4, 4, t), turn: between(-3, 3, t) };
  }
  if (phase === 'editing' || phase === 'running_command') {
    const t = swing(now, 450);
    return { ...still, y: between(0, -3, t), sx: between(1.04, 0.98, t), sy: between(0.95, 1.03, t) };
  }
  if (phase === 'waiting_input') {
    const t = (now % 1400) / 1400;
    return { ...still, y: t > 0.4 && t < 0.72 ? -8 * Math.sin(((t - 0.4) / 0.32) * Math.PI) : 0 };
  }
  if (phase === 'error') {
    const t = (now % 1200) / 1200;
    return { ...still, x: t > 0.6 ? 3 * Math.sin(((t - 0.6) / 0.4) * Math.PI * 4) : 0 };
  }
  if (phase === 'idle') {
    const t = swing(now, 2600);
    return { ...still, sx: between(1, 1.03, t), sy: between(1, 0.94, t) };
  }
  return { ...still, y: between(0, -3, swing(now, 1500)) };
}

/**
 * Draws the character of `agent` (`id, provider, phase, active, helper`) with its logo centred at
 * (cx, cy) and `size` wide. `now` null leaves it still, without the object. False while the logo loads.
 */
export function drawMascot(ctx, agent, cx, cy, size, { now = null, color, propColor = color }) {
  const phase = mascotPhase(agent.phase, agent.active);
  const move = pose(phase, now);
  const k = size / LOGO;
  const half = LOGO / 2;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(k, k);
  if (now !== null) {
    ctx.save();
    const up = swing(now, 1100) * -3;
    ctx.imageSmoothingEnabled = false;
    const prop = sprite(`${phase}|${propColor}`, PROP[phase], { p: propColor });
    ctx.drawImage(prop, half - 1, -half - 1 + up, prop.width * PIXEL, prop.height * PIXEL);
    ctx.restore();
  }
  // It leans and squashes on its feet.
  ctx.translate(move.x, half + move.y);
  ctx.rotate((move.turn * Math.PI) / 180);
  ctx.scale(move.sx, move.sy);
  const drawn = drawLogo(ctx, agent.provider, 0, -half, LOGO, color);
  if (drawn) {
    const trait = traitOf(agent.id, agent.provider, agent.helper);
    const { a, b, rows } = TRAIT_ART[trait];
    const hat = sprite(`hat:${trait}`, rows, { a, b });
    const [w, h] = [hat.width * PIXEL, hat.height * PIXEL];
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(hat, -w / 2, -LOGO + (TOP[agent.provider] || 0) + 1 - h, w, h);
  }
  ctx.restore();
  return drawn;
}

/** What `drawMascot` needs from a node of the graph. */
export const agentOf = (node) => ({ id: node.id, provider: node.provider, phase: node.phase, active: node.active, helper: node.kind === 'subagent' });
