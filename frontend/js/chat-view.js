/** Chat follow/scroll/rail behavior (SRP: viewport only, no message content). */
import { S } from './state.js';
import { clearFoldFollow, isUserInteractingWithLog, scheduleFoldResume } from './messages-view.js';
import { updateScrollButton } from './render.js';
import { $, element } from './dom.js';

export function attachMessagesFollow() {
  const root = $('#messages');
  root.addEventListener('scroll', () => {
    S.stickToBottom = root.scrollHeight - root.scrollTop - root.clientHeight < 90;
  }, { passive: true });
}

/** Re-pin the transcript to the bottom immediately (new task, new message, explicit jump). */

export function forceFollowMessages() {
  S.stickToBottom = true;
  const root = $('#messages');
  if (!root) return;
  root.scrollTop = root.scrollHeight;
  updateScrollButton();
  // Content can grow after the click (fold height transitions, async media), leaving the
  // viewport mid-scroll; re-pin on the next frame if we are still following.
  requestAnimationFrame(() => {
    if (!S.stickToBottom) return;
    root.scrollTop = root.scrollHeight;
    updateScrollButton();
  });
}

/** The right rail follows the newest diff file / running terminal, but stops when the user scrolls it. */

export function attachObservabilityFollow() {
  document.addEventListener('scroll', (event) => {
    const pane = event.target;
    if (!(pane instanceof HTMLElement) || !pane.classList.contains('drawer-pane')) return;
    S.followObservability = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 60;
  }, { passive: true, capture: true });
}

export function scrollObservabilityTo(el) {
  if (!el || !S.followObservability) return;
  const pane = el.closest('.drawer-pane');
  if (!pane || pane.classList.contains('hidden')) return;
  requestAnimationFrame(() => {
    if (S.followObservability) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });
}

export function captureLogScrollStates(node) {
  const map = new Map();
  if (!node) return map;
  const items = node.querySelectorAll('.tool-list, .reasoning-content, .activity-list');
  for (const item of items) {
    const key = item.closest('.fold')?.dataset?.key || item.className;
    map.set(key, {
      scrollTop: item.scrollTop,
      scrollHeight: item.scrollHeight,
      scrolledUp: item.dataset.scrolledUp === 'true' || (item.scrollHeight - item.scrollTop - item.clientHeight > 35),
      // The live reasoning panel follows the newest text; only an explicit scroll-up or selection stops it, never hover.
      isInteracting: isUserInteractingWithLog(item, { ignoreHover: item.classList.contains('reasoning-content') }),
    });
  }
  return map;
}

export function restoreLogScrollStates(node, previousStates) {
  if (!node) return;
  const items = node.querySelectorAll('.tool-list, .reasoning-content, .activity-list');
  for (const item of items) {
    const key = item.closest('.fold')?.dataset?.key || item.className;
    const prev = previousStates.get(key);
    if (prev) {
      // Keep the user's position and its pending countdown, so a rebuild never cancels an auto-resume.
      if (prev.scrolledUp) {
        item.dataset.scrolledUp = 'true';
        scheduleFoldResume(key, S.foldManualUntil.get(key) ?? Date.now() + S.FOLLOW_RESUME_MS);
        item.scrollTop = prev.scrollTop;
      } else if (prev.isInteracting) item.scrollTop = prev.scrollTop;
      else { item.scrollTop = item.scrollHeight; clearFoldFollow(item); }
    } else if (!isUserInteractingWithLog(item, { ignoreHover: item.classList.contains('reasoning-content') })) {
      item.scrollTop = item.scrollHeight;
      clearFoldFollow(item);
    }
  }
}

export function scheduleChatPin() {
  if (S.chatPinQueued) return;
  S.chatPinQueued = true;
  requestAnimationFrame(() => { S.chatPinQueued = false; updateChatPin(); });
}

/** Keep the header-extension pin flush with the top of the transcript viewport (it no longer sits in flow). */

export function positionChatPin() {
  const pin = $('#chat-pin');
  const root = $('#messages');
  const chat = document.querySelector('.chat');
  if (!pin || !root || !chat) return;
  const offset = root.getBoundingClientRect().top - chat.getBoundingClientRect().top - chat.clientTop;
  pin.style.top = `${Math.round(offset)}px`;
}

export function updateChatPin() {
  const root = $('#messages');
  const pin = $('#chat-pin');
  if (!root || !pin) return;
  const task = S.selectedTask;
  const nodes = task ? [...root.querySelectorAll('.message[data-index]')] : [];
  if (!nodes.length) { pin.classList.add('hidden'); markActiveRailInteraction(-1); return; }

  const viewport = root.getBoundingClientRect();
  const viewTop = viewport.top;
  const viewBottom = viewport.bottom;
  const rects = nodes.map((node) => node.getBoundingClientRect());

  // One entry per interaction: its first node is the user message, and its span runs until the next
  // interaction starts. Measuring each span against the viewport lets us pick the interaction that
  // genuinely dominates what is on screen, instead of the header that happens to sit just above the fold.
  const interactions = [];
  nodes.forEach((node, position) => {
    const index = Number(node.dataset.index);
    if (task.messages[index]?.role !== 'user') return;
    interactions.push({ startIndex: index, position });
  });
  if (!interactions.length) { pin.classList.add('hidden'); markActiveRailInteraction(-1); return; }

  const lastBottom = rects[rects.length - 1]?.bottom ?? viewBottom;
  const visibleHeight = (position) => {
    const top = rects[position].top;
    const next = interactions.find((item) => item.position > position);
    const bottom = next ? rects[next.position].top : lastBottom;
    return Math.max(0, Math.min(bottom, viewBottom) - Math.max(top, viewTop));
  };

  // The interaction filling the most of the viewport wins; ties keep the earlier one.
  let best = interactions[0];
  let bestVisible = -1;
  for (const item of interactions) {
    const visible = visibleHeight(item.position);
    if (visible > bestVisible + 0.5) { best = item; bestVisible = visible; }
  }
  // Nothing measurable (e.g. blank space at the very end): keep the last interaction above the fold.
  if (bestVisible <= 0) {
    for (const item of interactions) if (rects[item.position].top <= viewBottom) best = item;
  }

  markActiveRailInteraction(best.startIndex);
  const startRect = rects[best.position];
  // Only necessary once the interaction's own header (the user message) has scrolled out of view.
  if (startRect.bottom > viewTop + 4) { pin.classList.add('hidden'); return; }
  positionChatPin();
  const label = $('#chat-pin-label');
  const content = String(task.messages[best.startIndex]?.content || '').replace(/\s+/g, ' ').trim();
  if (label) label.textContent = content || 'Interacción';
  pin.dataset.index = String(best.startIndex);
  pin.title = `Ir al inicio: ${content.slice(0, 120)}`;
  // Every interaction starts with a user message, so the pin is styled with the user's accent colour.
  pin.classList.add('user');
  pin.classList.remove('hidden');
}

/** Smoothly bring the message at `index` to the top of the transcript. */

export function scrollToInteraction(index) {
  const root = $('#messages');
  if (!root || !Number.isFinite(index)) return;
  const node = root.querySelector(`.message[data-index="${index}"]`);
  if (!node) return;
  const delta = node.getBoundingClientRect().top - root.getBoundingClientRect().top;
  root.scrollTo({ top: Math.max(0, root.scrollTop + delta - 10), behavior: 'smooth' });
}

export function interactionLabel(content, position) {
  const clean = String(content || '').replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, 90) : `Interacción ${position}`;
}

export function markActiveRailInteraction(index) {
  for (const node of document.querySelectorAll('#chat-rail .active')) node.classList.remove('active');
  if (!Number.isFinite(index) || index < 0) return;
  document.querySelector(`.chat-rail-tick[data-index="${index}"]`)?.classList.add('active');
  document.querySelector(`.chat-rail-item[data-index="${index}"]`)?.classList.add('active');
}

/** Align the rail container with the transcript viewport (below the header, above the composer). */

export function positionChatRail() {
  const rail = $('#chat-rail');
  const root = $('#messages');
  const chat = document.querySelector('.chat');
  if (!rail || !root || !chat) return;
  const chatRect = chat.getBoundingClientRect();
  const rootRect = root.getBoundingClientRect();
  const top = `${Math.round(rootRect.top - chatRect.top + 6)}px`;
  const height = `${Math.max(0, Math.round(rootRect.height - 12))}px`;
  if (rail.style.top !== top) rail.style.top = top;
  if (rail.style.height !== height) rail.style.height = height;
}

export function scheduleChatRail() {
  if (S.chatRailQueued) return;
  S.chatRailQueued = true;
  requestAnimationFrame(() => { S.chatRailQueued = false; renderChatRail(); });
}

export function renderChatRail() {
  const rail = $('#chat-rail');
  const ticks = $('#chat-rail-ticks');
  const menu = $('#chat-rail-menu');
  const root = $('#messages');
  if (!rail || !ticks || !menu || !root) return;
  const task = S.selectedTask;
  const interactions = [];
  if (task) {
    task.messages.forEach((message, index) => {
      if (message.role === 'user' && !(message.hidden && !S.showHidden)) interactions.push({ index, content: message.content });
    });
  }
  // A single interaction needs no navigator.
  if (interactions.length < 2) {
    rail.classList.add('hidden');
    if (S.chatRailSig) { ticks.replaceChildren(); menu.replaceChildren(); S.chatRailSig = ''; }
    return;
  }
  positionChatRail();
  rail.classList.remove('hidden');
  // Only rebuild the ticks and the popover when the interactions change; streaming just repositions the ticks.
  const signature = interactions.map((item) => item.index).join(',');
  if (signature !== S.chatRailSig) {
    ticks.replaceChildren();
    menu.replaceChildren();
    interactions.forEach((item, position) => {
      const label = interactionLabel(item.content, position + 1);
      const tick = element('button', 'chat-rail-tick');
      tick.type = 'button';
      tick.dataset.index = String(item.index);
      tick.title = label;
      tick.setAttribute('aria-label', label);
      ticks.append(tick);
      const row = element('button', 'chat-rail-item', label);
      row.type = 'button';
      row.dataset.index = String(item.index);
      row.setAttribute('aria-label', label);
      menu.append(row);
    });
    S.chatRailSig = signature;
  }
  // Evenly space the ticks as a compact, centred group (a stable navigator) instead of stretching them across
  // the whole transcript, which read as sparse and uneven.
  const railHeight = ticks.clientHeight || 0;
  const count = interactions.length;
  const rawGap = count > 1 && railHeight > 0 ? (railHeight - 12) / (count - 1) : 0;
  const gap = count > 1 ? Math.max(3, Math.min(14, rawGap)) : 0;
  const total = gap * Math.max(0, count - 1);
  const start = Math.max(4, (railHeight - total) / 2);
  [...ticks.children].forEach((tick, index) => { tick.style.top = `${Math.round(start + index * gap)}px`; });
}
