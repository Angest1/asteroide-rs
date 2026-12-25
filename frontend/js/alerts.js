import { $ } from './dom.js';

let audioContext = null;
let alertsArmed = false;
const announcedStatuses = new Map();

export function ensureAudioContext() {
  if (audioContext) return audioContext;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  try { audioContext = new Ctx(); } catch { audioContext = null; }
  return audioContext;
}

/** A short two-tone pop with a soft click transient, synthesized with the Web Audio API. */
export function playCompletionPop() {
  const ctx = ensureAudioContext();
  if (!ctx) return;
  if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
  const now = ctx.currentTime + 0.005;
  const master = ctx.createGain();
  master.gain.setValueAtTime(0.0001, now);
  master.gain.exponentialRampToValueAtTime(0.16, now + 0.014);
  master.gain.exponentialRampToValueAtTime(0.0001, now + 0.34);
  master.connect(ctx.destination);

  const body = ctx.createOscillator();
  body.type = 'sine';
  body.frequency.setValueAtTime(760, now);
  body.frequency.exponentialRampToValueAtTime(392, now + 0.18);
  const bodyGain = ctx.createGain();
  bodyGain.gain.setValueAtTime(1, now);
  bodyGain.gain.exponentialRampToValueAtTime(0.2, now + 0.2);
  body.connect(bodyGain).connect(master);

  const shimmer = ctx.createOscillator();
  shimmer.type = 'triangle';
  shimmer.frequency.setValueAtTime(1520, now);
  shimmer.frequency.exponentialRampToValueAtTime(880, now + 0.1);
  const shimmerGain = ctx.createGain();
  shimmerGain.gain.setValueAtTime(0.22, now);
  shimmerGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.16);
  shimmer.connect(shimmerGain).connect(master);

  const frames = Math.max(1, Math.floor(ctx.sampleRate * 0.02));
  const clickBuffer = ctx.createBuffer(1, frames, ctx.sampleRate);
  const clickData = clickBuffer.getChannelData(0);
  for (let i = 0; i < frames; i += 1) clickData[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / frames, 3);
  const click = ctx.createBufferSource();
  click.buffer = clickBuffer;
  const clickGain = ctx.createGain();
  clickGain.gain.value = 0.1;
  click.connect(clickGain).connect(master);

  body.start(now); body.stop(now + 0.36);
  shimmer.start(now); shimmer.stop(now + 0.18);
  click.start(now); click.stop(now + 0.02);
}

/** Browsers block audio and notifications until the first gesture, so arm both on the first interaction. */
export function armCompletionAlerts() {
  if (alertsArmed) return;
  alertsArmed = true;
  ensureAudioContext();
  if ('Notification' in window && Notification.permission === 'default') {
    void Notification.requestPermission().catch(() => {});
  }
}

export function initAlertTriggers() {
  window.addEventListener('pointerdown', armCompletionAlerts);
  window.addEventListener('keydown', armCompletionAlerts);
}

export function completionTitle(task, agentNames = {}) {
  const agent = agentNames[task.agent] || 'AsteroIDE';
  if (task.status === 'failed') return `${agent}: la tarea falló`;
  if (task.status === 'interrupted') return `${agent}: tarea interrumpida`;
  if (task.status === 'blocked') return `${agent}: tarea bloqueada`;
  return `${agent}: tarea completada`;
}

export async function showCompletionNotification(task, agentNames = {}, onSelectTask) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const title = completionTitle(task, agentNames);
  const body = (task.title || task.prompt || 'La tarea terminó.').slice(0, 160);
  const options = { body, icon: '/icon-192.png', badge: '/icon-192.png', tag: `swe-task-${task.id}`, silent: true };
  try {
    const registration = await navigator.serviceWorker?.getRegistration?.();
    if (registration?.showNotification) { await registration.showNotification(title, options); return; }
  } catch { /* fall back to a page notification below */ }
  try {
    const notification = new Notification(title, options);
    notification.onclick = () => { window.focus(); if (onSelectTask) void onSelectTask(task.id); notification.close(); };
  } catch { /* some platforms disallow page notifications */ }
}

export function announceCompletion(task, agentNames = {}, onSelectTask) {
  playCompletionPop();
  const focused = !document.hidden && document.hasFocus();
  if (!focused) void showCompletionNotification(task, agentNames, onSelectTask);
}

/** Announce each task that transitions from an active state to a finished one. */
export function detectTaskCompletions(tasks, activeStatuses, selectedTaskId, agentNames, onSelectTask, onCollapseTurnPanels) {
  if (!Array.isArray(tasks)) return;
  const finished = new Set(['completed', 'failed', 'interrupted', 'blocked']);
  for (const task of tasks) {
    const previous = announcedStatuses.get(task.id);
    announcedStatuses.set(task.id, task.status);
    if (previous === undefined) continue; // first sighting: only remember it
    if (!activeStatuses.includes(previous) || !finished.has(task.status)) continue;
    announceCompletion(task, agentNames, onSelectTask);
    // Tidy the finished conversation: collapse expanded diffs/terminals once the turn settles.
    if (task.id === selectedTaskId && onCollapseTurnPanels) {
      setTimeout(onCollapseTurnPanels, 180);
    }
  }
}
