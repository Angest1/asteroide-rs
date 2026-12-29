/** Images one agent opened: a single line of small pictures, the latest on the right, with buttons to move along it. */
import { element, icon } from '../../dom.js';
import { t } from '../../i18n.js';
import { actionIcon } from '../radar-icons.js';
import { oldestFirst } from '../radar-model.js';
import { getMediaThumbDataUrl } from '../radar-media-thumbs.js';
import { agoText } from './limits-card.js';

const still = () => window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches || false;

function mover(way) {
  const btn = element('button', `strip-move is-${way}`);
  btn.type = 'button';
  btn.title = t(`gallery.${way}`);
  btn.setAttribute('aria-label', btn.title);
  btn.append(icon(way === 'prev' ? 'chevron-left' : 'chevron-right'));
  btn.onclick = (e) => {
    const track = e.currentTarget.parentElement.querySelector('.strip-track');
    track.scrollBy({ left: track.clientWidth * (way === 'prev' ? -0.8 : 0.8), behavior: still() ? 'auto' : 'smooth' });
  };
  return btn;
}

/** Strips left at their right end: they stay there when a new picture comes in. */
const away = new WeakSet();

/** `seen`: `{ path, seenMs }`, in any order. */
export function imageStrip(seen, onOpenFile) {
  const images = oldestFirst(seen);
  const all = images.map((img) => img.path.replaceAll('\\', '/'));
  const strip = element('div', 'image-strip');
  strip.dataset.key = 'images';
  const track = element('div', 'strip-track');
  track.setAttribute('role', 'group');
  track.setAttribute('aria-label', t('gallery.title'));
  images.forEach((img, i) => {
    const btn = element('button', 'strip-thumb');
    btn.type = 'button';
    btn.dataset.key = all[i];
    btn.title = `${all[i].split('/').pop()} · ${t('gallery.seen', { ago: agoText(img.seenMs) })}`;
    btn.setAttribute('aria-label', btn.title);
    const src = getMediaThumbDataUrl(all[i], img.seenMs);
    if (src) {
      const pic = element('img');
      pic.src = src;
      pic.alt = '';
      btn.append(pic);
    } else btn.append(actionIcon('image'));
    btn.onclick = () => onOpenFile(all[i], { gallery: all });
    track.append(btn);
  });
  strip.append(mover('prev'), track, mover('next'));
  return strip;
}

function syncTrack(track) {
  const [prev, next] = ['.is-prev', '.is-next'].map((name) => track.parentElement.querySelector(name));
  const end = track.scrollWidth - track.clientWidth;
  track.parentElement.classList.toggle('is-long', end > 1);
  prev.setAttribute('aria-disabled', String(track.scrollLeft <= 1));
  next.setAttribute('aria-disabled', String(track.scrollLeft >= end - 1));
}

/** Keep the buttons right while a strip moves. Set once on the host of the cards. */
export function bindStrips(host) {
  host.addEventListener('scroll', (e) => {
    const track = e.target;
    if (!track.classList?.contains('strip-track')) return;
    if (track.scrollLeft < track.scrollWidth - track.clientWidth - 4) away.add(track);
    else away.delete(track);
    syncTrack(track);
  }, { capture: true, passive: true });
}

/** Where a picture is seen, also when its strip has moved. */
const seenAt = (el) => el.offsetLeft - el.parentElement.scrollLeft;

/** Runs `update`, shows the latest pictures and slides those that a new one pushed aside. */
export function moveStrips(host, update) {
  const before = new Map([...host.querySelectorAll('.strip-thumb')].map((el) => [el, seenAt(el)]));
  update();
  host.querySelectorAll('.strip-track').forEach((track) => {
    syncTrack(track);
    // The person who went back to older pictures stays there.
    if (away.has(track)) return;
    track.scrollLeft = track.scrollWidth;
    syncTrack(track);
  });
  if (still()) return;
  for (const [el, left] of before) {
    const by = el.isConnected ? left - seenAt(el) : 0;
    if (Math.abs(by) > 1) el.animate([{ transform: `translateX(${by}px)` }, { transform: 'none' }], { duration: 380, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
  }
}
