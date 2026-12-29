/**
 * Reusable read-only Multimedia Viewer (Images with zoom/checkerboard, Video, Audio).
 * Fetches binary bytes via authenticated `apiBlob()` and manages `blob:` URL lifecycle cleanly.
 */
import { apiBlob } from './api.js';
import { element, icon } from './dom.js';
import { highlightCode } from './editor-highlighter.js';
import { t } from './i18n.js';
import { renderMarkdown } from './markdown.js';
import { actionIcon } from './radar/radar-icons.js';
import { showNotice } from './ui.js';

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|ico|avif|svg)$/i;
const VIDEO_EXT = /\.(mp4|m4v|webm|ogv|mov)$/i;
const AUDIO_EXT = /\.(mp3|wav|ogg|m4a|flac|aac|opus)$/i;
const MARKDOWN_EXT = /\.(md|mdx|markdown)$/i;
const PLAIN_TEXT_EXT = /\.(txt|rst|adoc|log)$/i;

export function mediaKindFor(path) {
  const s = String(path || '');
  if (IMAGE_EXT.test(s)) return 'image';
  if (VIDEO_EXT.test(s)) return 'video';
  if (AUDIO_EXT.test(s)) return 'audio';
  return null;
}

export function isSvgPath(path) {
  return /\.svg$/i.test(String(path || ''));
}

export function isMarkdownPath(path) {
  return MARKDOWN_EXT.test(String(path || ''));
}

export function isTextPreviewPath(path) {
  const s = String(path || '');
  return MARKDOWN_EXT.test(s) || PLAIN_TEXT_EXT.test(s);
}

/** Renders a strictly read-only Markdown or plain-text document preview. */
export function renderTextDocument(container, text, filePath = '') {
  if (isMarkdownPath(filePath)) {
    renderMarkdownDocument(container, text);
    return;
  }
  const wrap = element('div', 'md-viewer-wrap');
  const article = element('article', 'md-viewer-doc text-viewer-doc');
  const raw = String(text || '').replace(/\r\n?/g, '\n');
  const blocks = raw.split(/\n{2,}/);
  for (const block of blocks) {
    if (!block.trim()) continue;
    const p = element('p', 'md-paragraph text-viewer-para');
    p.textContent = block;
    article.append(p);
  }
  if (!article.childElementCount) {
    article.append(element('p', 'muted', t('editor.emptyFile')));
  }
  wrap.append(article);
  container.replaceChildren(wrap);
}

/** Renders a strictly read-only Markdown document with syntax-highlighted code blocks. */
export function renderMarkdownDocument(container, text) {
  const wrap = element('div', 'md-viewer-wrap');
  const article = element('article', 'md-viewer-doc markdown');
  article.append(renderMarkdown(String(text || '')));
  // Strictly read-only: never show write/apply controls on code blocks.
  for (const apply of article.querySelectorAll('.code-apply')) apply.remove();
  for (const block of article.querySelectorAll('.code-block')) {
    const lang = block.querySelector('.code-lang')?.textContent?.trim() || '';
    const codeEl = block.querySelector('pre code');
    if (codeEl && codeEl.textContent) {
      const raw = codeEl.textContent;
      // agent-lint-ignore sec-no-unsafe-html: highlightCode escapes file text safely
      codeEl.innerHTML = highlightCode(raw, lang && lang !== 'texto' ? lang : 'plaintext');
      codeEl.classList.add('hljs');
    }
    const copyBtn = block.querySelector('.code-copy');
    if (copyBtn && codeEl) {
      copyBtn.onclick = async () => {
        try {
          await navigator.clipboard.writeText(codeEl.textContent || '');
          showNotice(t('common.copied'));
        } catch { /* ignore */ }
      };
    }
  }
  wrap.append(article);
  container.replaceChildren(wrap);
}

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function fileExt(path) {
  const m = String(path || '').match(/\.([a-z0-9]+)$/i);
  return m ? m[1].toUpperCase() : '';
}

function baseName(path) {
  return String(path || '').split(/[\\/]/).filter(Boolean).pop() || String(path || '');
}

/**
 * Mounts an image, video, or audio preview inside `container`.
 * Returns `{ dispose() }` to cancel pending work and revoke the `blob:` URL.
 */
export function mountMediaViewer(container, { url, filePath, gallery = null, galleryIndex = -1, onNavigate = null }) {
  let disposed = false;
  let objectUrl = null;
  let keyHandler = null;
  const kind = mediaKindFor(filePath);
  const dispose = () => {
    disposed = true;
    if (keyHandler) {
      window.removeEventListener('keydown', keyHandler);
      keyHandler = null;
    }
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
      objectUrl = null;
    }
  };

  if (!kind) {
    container.replaceChildren(element('div', 'rrd-state-msg', t('editor.binaryNotice')));
    return { dispose };
  }

  container.replaceChildren(element('div', 'rrd-state-msg', t('common.loading')));

  void apiBlob(url).then(({ blob, size }) => {
    if (disposed) return;
    objectUrl = URL.createObjectURL(blob);
    const wrap = element('div', `media-viewer media-viewer-${kind}`);
    const metaBar = element('div', 'media-meta-bar');
    const metaInfo = element('span', 'media-meta-info', [fileExt(filePath), fmtBytes(size)].filter(Boolean).join(' · '));
    metaBar.append(metaInfo);

    if (kind === 'image') {
      let mode = 'fit'; // 'fit' | 'zoom'
      let scale = 1;
      const controls = element('div', 'media-zoom-controls');
      const fitBtn = element('button', 'rrd-btn active', t('media.fit'));
      fitBtn.type = 'button';
      const actualBtn = element('button', 'rrd-btn', '100%');
      actualBtn.type = 'button';
      const outBtn = element('button', 'rrd-btn', '−');
      outBtn.type = 'button';
      outBtn.setAttribute('aria-label', t('media.zoomOut'));
      const inBtn = element('button', 'rrd-btn', '+');
      inBtn.type = 'button';
      inBtn.setAttribute('aria-label', t('media.zoomIn'));
      const pctEl = element('span', 'media-zoom-pct', t('media.fit'));

      const stage = element('div', 'media-image-stage');
      const img = document.createElement('img');
      img.className = 'media-image is-fit';
      img.src = objectUrl;
      img.alt = baseName(filePath);
      img.draggable = false;

      const applyZoom = () => {
        const isFit = mode === 'fit';
        img.classList.toggle('is-fit', isFit);
        fitBtn.classList.toggle('active', isFit);
        actualBtn.classList.toggle('active', !isFit && Math.abs(scale - 1) < 0.01);
        if (isFit) {
          img.style.width = '';
          img.style.height = '';
          pctEl.textContent = t('media.fit');
        } else {
          const nw = img.naturalWidth || 0;
          if (nw > 0) img.style.width = `${Math.round(nw * scale)}px`;
          img.style.height = 'auto';
          pctEl.textContent = `${Math.round(scale * 100)}%`;
        }
      };

      img.onload = () => {
        if (disposed) return;
        const dims = img.naturalWidth && img.naturalHeight ? `${img.naturalWidth} × ${img.naturalHeight} px` : '';
        metaInfo.textContent = [dims, fileExt(filePath), fmtBytes(size)].filter(Boolean).join(' · ');
        applyZoom();
      };
      img.onclick = () => {
        if (mode === 'fit') { mode = 'zoom'; scale = 1; }
        else { mode = 'fit'; }
        applyZoom();
      };
      fitBtn.onclick = () => { mode = 'fit'; applyZoom(); };
      actualBtn.onclick = () => { mode = 'zoom'; scale = 1; applyZoom(); };
      outBtn.onclick = () => {
        mode = 'zoom';
        scale = Math.max(0.25, Math.round((scale / 1.25) * 100) / 100);
        applyZoom();
      };
      inBtn.onclick = () => {
        mode = 'zoom';
        scale = Math.min(4, Math.round((scale * 1.25) * 100) / 100);
        applyZoom();
      };

      controls.append(fitBtn, actualBtn, outBtn, pctEl, inBtn);
      if (Array.isArray(gallery) && gallery.length > 1 && onNavigate && galleryIndex >= 0) {
        const nav = element('div', 'media-gallery-nav');
        const prevBtn = element('button', 'rrd-btn');
        prevBtn.type = 'button';
        prevBtn.title = t('media.prevImage');
        prevBtn.setAttribute('aria-label', prevBtn.title);
        prevBtn.append(icon('chevron-left'));
        const counter = element('span', 'media-zoom-pct', `${galleryIndex + 1} / ${gallery.length}`);
        const nextBtn = element('button', 'rrd-btn');
        nextBtn.type = 'button';
        nextBtn.title = t('media.nextImage');
        nextBtn.setAttribute('aria-label', nextBtn.title);
        nextBtn.append(icon('chevron-right'));

        const step = (delta) => {
          const nextIdx = (galleryIndex + delta + gallery.length) % gallery.length;
          onNavigate(gallery[nextIdx]);
        };
        prevBtn.onclick = () => step(-1);
        nextBtn.onclick = () => step(1);
        keyHandler = (e) => {
          const tag = (e.target?.tagName || '').toLowerCase();
          if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.ctrlKey || e.metaKey || e.altKey) return;
          if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
          else if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
        };
        window.addEventListener('keydown', keyHandler);
        nav.append(prevBtn, counter, nextBtn);
        metaBar.append(nav);
      }
      metaBar.append(controls);
      stage.append(img);
      wrap.append(stage, metaBar);
    } else if (kind === 'video') {
      const stage = element('div', 'media-video-stage');
      const video = document.createElement('video');
      video.className = 'media-video';
      video.controls = true;
      video.playsInline = true;
      video.preload = 'metadata';
      video.src = objectUrl;
      video.onloadedmetadata = () => {
        if (disposed) return;
        const dims = video.videoWidth && video.videoHeight ? `${video.videoWidth} × ${video.videoHeight}` : '';
        metaInfo.textContent = [dims, fmtTime(video.duration), fileExt(filePath), fmtBytes(size)].filter(Boolean).join(' · ');
      };
      stage.append(video);
      wrap.append(stage, metaBar);
    } else if (kind === 'audio') {
      const stage = element('div', 'media-audio-stage');
      const card = element('div', 'media-audio-card');
      const title = element('div', 'media-audio-title');
      title.append(actionIcon('activity', 'tone-info'), element('strong', '', baseName(filePath)));
      const audio = document.createElement('audio');
      audio.className = 'media-audio';
      audio.controls = true;
      audio.preload = 'metadata';
      audio.src = objectUrl;
      audio.onloadedmetadata = () => {
        if (disposed) return;
        metaInfo.textContent = [fmtTime(audio.duration), fileExt(filePath), fmtBytes(size)].filter(Boolean).join(' · ');
      };
      card.append(title, audio);
      stage.append(card);
      wrap.append(stage, metaBar);
    }

    container.replaceChildren(wrap);
  }).catch((err) => {
    if (disposed) return;
    container.replaceChildren(element('div', 'rrd-state-msg', err.message || t('media.loadError')));
  });

  return { dispose };
}
