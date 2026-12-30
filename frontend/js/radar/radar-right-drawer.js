/**
 * Floating translucent Right Contextual Drawer (`D-UX-01`..`D-UX-04`).
 * Opens non-blockingly over the Radar stage when clicking any Graph node, file, or Chat/Activity/List item.
 * Supports inline Code (syntax highlighted + line numbers + search), Diff, Session, Workspace, and Command views.
 */
import { api } from '../api.js';
import { absoluteChangePath, createFileAccordion } from '../changes-view.js';
import { element, icon } from '../dom.js';
import { highlightCode, languageFor } from '../editor-highlighter.js';
import { copyEditorPath, renderUnifiedDiff } from '../editor-view.js';
import { fmtTokens, modelChip, modelLabel } from '../format.js';
import { applyTranslations, t } from '../i18n.js';
import { isSvgPath, isTextPreviewPath, mediaKindFor, mountMediaViewer, renderTextDocument } from '../media-viewer.js';
import { S } from '../state.js';
import { createTerminalItem } from '../terminals-view.js';
import { elapsed, originLabel, phaseLabel, providerMeta } from './radar-graph.js';
import { actionIcon, nodeAction, nodeOps, phaseIcon } from './radar-icons.js';
import { agentMark } from './status/agent-mark.js';
import { LivePane, sectionHead } from './radar-live-pane.js';
import { actionNow, ago, commandText, fileKey, fileNodeId, isRunning, nodeName, oldestFirst } from './radar-model.js';
import { morph } from './radar-morph.js';

const kindLabel = (kind) => t(`graph.kind.${kind}`, {}, kind || '');
const edgeLabel = (kind) => t(`graph.edge.${kind}`, {}, kind || '');
const baseName = (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || String(p || '');

function factList(rows) {
  const dl = element('dl', 'radar-facts');
  for (const [name, value] of rows) {
    if (!value) continue;
    dl.append(element('dt', '', name), element('dd', '', value));
  }
  return dl;
}

/** A row that comes in after the ones above it. */
function entering(row, idx) {
  row.classList.add('list-enter');
  row.style.setProperty('--i', String(Math.min(idx, 8)));
  return row;
}

function agentTag(id, provider, extra = '', model = '') {
  const meta = providerMeta(provider);
  const tag = element('span', 'radar-provider-tag');
  tag.append(agentMark(id, provider, { live: true }), element('span', '', extra ? `${meta.label} · ${extra}` : meta.label), modelChip(model));
  return tag;
}

export class RadarRightDrawer {
  constructor(root, { onOpenInCode, onOpenChat, onFocusNode, onShowDrawer, onClose, resolveFile } = {}) {
    this.root = root;
    this.onOpenInCode = onOpenInCode;
    this.onOpenChat = onOpenChat;
    this.onFocusNode = onFocusNode;
    this.onShowDrawer = onShowDrawer;
    this.onClose = onClose;
    this.resolveFile = resolveFile;

    this.isOpen = false;
    this.stack = [];
    this.snapshot = null;
    this.reqToken = 0;
    this.pane = null;
    this.fileState = null;
    this.mediaHandle = null;
    this.sessionImages = [];

    this.buildShell();
  }

  buildShell() {
    this.head = element('header', 'rrd-head');
    this.backBtn = element('button', 'rrd-icon-btn hidden');
    this.backBtn.type = 'button';
    this.backBtn.dataset.i18nTitle = 'common.back';
    this.backBtn.dataset.i18nAriaLabel = 'common.back';
    this.backBtn.append(icon('chevron-left'));
    this.backBtn.onclick = () => this.goBack();

    const copy = element('div', 'rrd-head-copy');
    this.titleEl = element('div', 'rrd-title');
    this.subtitleEl = element('div', 'rrd-subtitle');
    copy.append(this.titleEl, this.subtitleEl);

    this.head.append(this.backBtn, copy);
    this.body = element('div', 'rrd-body');
    this.root.replaceChildren(this.head, this.body);
    applyTranslations(this.root);
    this.renderEmpty();
  }

  renderEmpty() {
    this.setHeader('compass', 'tool', 'Inspector', '');
    this.body.replaceChildren(element('div', 'rrd-state-msg', t('detail.pick')));
  }

  /** Paints its texts again after a change of language. */
  relabel() {
    this.disposeMedia();
    if (this.current()) this.renderCurrent();
    else this.renderEmpty();
  }

  current() {
    return this.stack[this.stack.length - 1] || null;
  }

  show() {
    this.isOpen = true;
    this.onShowDrawer?.(true);
  }

  disposeMedia() {
    if (this.mediaHandle) {
      this.mediaHandle.dispose();
      this.mediaHandle = null;
    }
  }

  close() {
    this.disposeMedia();
    if (!this.isOpen) return;
    this.isOpen = false;
    this.stack = [];
    this.fileState = null;
    this.onShowDrawer?.(false);
    this.onClose?.();
  }

  /** The panel was hidden from outside (its own X, the button of the header): what it showed is no longer selected. */
  hidden() {
    if (!this.isOpen) return;
    this.disposeMedia();
    this.isOpen = false;
    this.onClose?.();
  }

  goBack() {
    this.disposeMedia();
    if (this.stack.length <= 1) { this.close(); return; }
    this.stack.pop();
    this.renderCurrent();
  }

  setSnapshot(snap) {
    this.snapshot = snap;
    if (!this.isOpen) return;
    const cur = this.current();
    if (!cur || cur.type === 'file') return;
    // Update live node/session views without wiping file scroll or search state.
    this.renderCurrent(true);
  }

  openNode(node, { push = false } = {}) {
    if (!node) { this.close(); return; }
    if (node.kind === 'file' && (node.fullPath || node.label)) {
      this.openFile(node.fullPath || node.label, { node, push });
      return;
    }
    const entry = { type: 'node', node };
    if (push && this.stack.length) this.stack.push(entry);
    else this.stack = [entry];
    this.show();
    this.renderCurrent();
  }

  openFile(fullPath, { preferDiff = false, node = null, push = false, gallery = null } = {}) {
    if (!fullPath) return;
    const entry = { type: 'file', fullPath, preferDiff, node, gallery };
    if (push && this.stack.length) this.stack.push(entry);
    else this.stack = [entry];
    this.show();
    this.renderCurrent();
  }

  renderCurrent(isRefresh = false) {
    const cur = this.current();
    if (!cur) { this.close(); return; }
    this.backBtn.classList.toggle('hidden', this.stack.length <= 1);
    // News of the radar go to the body that is already there; anything else starts a new one.
    if (!isRefresh || this.pane?.entry !== cur) {
      if (this.pane) this.pane.gone = true;
      this.pane = null;
      this.reqToken += 1;
    }
    if (cur.type === 'file') {
      this.renderFileEntry(cur);
      return;
    }
    this.pane ||= new LivePane(cur, this.body);
    if (cur.node.kind === 'session' || cur.node.kind === 'subagent') {
      this.renderSessionEntry(cur.node);
    } else if (cur.node.kind === 'workspace' || cur.node.kind === 'worktree') {
      this.renderWorkspaceEntry(cur.node);
    } else {
      this.renderGenericNodeEntry(cur.node);
    }
  }

  setHeader(iconName, tone, title, subtitle = '') {
    const text = element('span', 'rrd-title-text', title);
    morph(this.titleEl, iconName ? [actionIcon(iconName, tone ? `tone-${tone}` : ''), text] : [text]);
    this.subtitleEl.textContent = subtitle;
    this.subtitleEl.title = subtitle;
    this.subtitleEl.classList.toggle('hidden', !subtitle);
  }

  collectImageGallery(currentPath) {
    const given = this.current()?.gallery;
    if (given) return { gallery: given, galleryIndex: given.indexOf(currentPath) };
    const seen = [];
    const add = (path, seenMs) => {
      if (path && mediaKindFor(path) === 'image') seen.push({ path, seenMs });
    };
    for (const img of this.sessionImages) add(img.path, img.seenMs);
    for (const n of this.snapshot?.nodes || []) {
      if (n.kind === 'file') add(n.fullPath || n.label, n.lastActivityMs);
    }
    for (const ev of this.snapshot?.recentEvents || []) {
      if (ev.targetPath) add(ev.targetPath, ev.timestampMs);
    }
    add(currentPath);
    const list = oldestFirst(seen).map((img) => img.path);
    const curKey = fileKey(currentPath);
    const index = list.findIndex((p) => fileKey(p) === curKey);
    return { gallery: list, galleryIndex: index };
  }

  async renderFileEntry(entry) {
    this.disposeMedia();
    const token = ++this.reqToken;
    const name = baseName(entry.fullPath);
    const ops = nodeOps(this.snapshot?.edges).get(fileNodeId(entry.fullPath));
    const act = nodeAction({ kind: 'file', label: name, fullPath: entry.fullPath }, ops);
    this.setHeader(act.icon, act.tone, name, entry.fullPath);

    const mediaKind = mediaKindFor(entry.fullPath);
    const isSvg = isSvgPath(entry.fullPath);
    const isMarkdown = isTextPreviewPath(entry.fullPath);
    const resolved = this.resolveFile ? await this.resolveFile(entry.fullPath) : null;
    if (token !== this.reqToken) return;

    const inWorkspace = Boolean(resolved?.relPath);
    const relPath = resolved?.relPath || '';
    const fileUrl = inWorkspace
      ? `/api/workspace/file?path=${encodeURIComponent(relPath)}`
      : `/api/workspace/file?observed=${encodeURIComponent(entry.fullPath)}`;
    const mediaUrl = inWorkspace
      ? `/api/workspace/media?path=${encodeURIComponent(relPath)}`
      : `/api/workspace/media?observed=${encodeURIComponent(entry.fullPath)}`;

    if (relPath) {
      this.subtitleEl.textContent = relPath;
      this.subtitleEl.title = entry.fullPath;
    }

    const hasPreview = Boolean(mediaKind || isMarkdown);
    const initialMode = hasPreview && !entry.preferDiff
      ? 'preview'
      : (entry.preferDiff && inWorkspace ? 'diff' : 'code');

    this.fileState = {
      fullPath: entry.fullPath,
      relPath,
      inWorkspace,
      fileUrl,
      mediaUrl,
      mediaKind,
      isSvg,
      isMarkdown,
      content: null,
      binary: false,
      language: languageFor(name),
      mode: initialMode,
      diffText: null,
      diffError: '',
      findOpen: false,
      findQuery: '',
      matches: [],
      matchIdx: -1,
    };

    const toolbar = this.buildFileToolbar();
    const findBar = this.buildFindBar();
    const contentHost = element('div', 'rrd-body');
    contentHost.append(element('div', 'rrd-state-msg', t('common.loading')));
    this.fileContentHost = contentHost;
    this.body.replaceChildren(toolbar, findBar, contentHost, this.buildRelatedFilesFooter(entry.fullPath));

    if (initialMode === 'preview' && mediaKind) {
      this.paintFileContent();
      return;
    }

    await this.loadFileText(token);
    if (token !== this.reqToken) return;
    if (this.fileState.mode === 'diff') await this.loadFileDiff(token);
    else this.paintFileContent();
  }

  async loadFileText(token) {
    const fs = this.fileState;
    if (!fs || !this.fileContentHost) return;
    try {
      const res = await api(fs.fileUrl);
      if (token !== this.reqToken) return;
      fs.content = res.content || '';
      fs.binary = res.binary === true;
    } catch (err) {
      if (token !== this.reqToken) return;
      fs.content = '';
      fs.binary = false;
      this.fileContentHost.replaceChildren(element('div', 'rrd-state-msg', err.message || t('errors.loadFailed')));
    }
  }

  buildFileToolbar() {
    const fs = this.fileState;
    const bar = element('div', 'rrd-toolbar');
    const seg = element('div', 'rrd-seg');
    seg.setAttribute('role', 'tablist');
    const buttons = [];

    const addSeg = (mode, label, onSelect) => {
      const b = element('button', `rrd-seg-btn${fs.mode === mode ? ' active' : ''}`, label);
      b.type = 'button';
      b.onclick = () => {
        fs.mode = mode;
        for (const item of buttons) item.btn.classList.toggle('active', item.mode === mode);
        onSelect();
      };
      buttons.push({ mode, btn: b });
      seg.append(b);
    };

    if (fs.mediaKind || fs.isMarkdown) {
      addSeg('preview', t('media.previewTab'), () => this.paintFileContent());
    }
    if (!fs.mediaKind || fs.isSvg) {
      addSeg('code', t('rightDrawer.codeTab'), () => {
        if (fs.content === null) {
          void this.loadFileText(this.reqToken).then(() => this.paintFileContent());
        } else {
          this.paintFileContent();
        }
      });
      if (fs.inWorkspace) {
        addSeg('diff', t('rightDrawer.diffTab'), () => {
          if (fs.diffText === null) void this.loadFileDiff(this.reqToken);
          else this.paintFileContent();
        });
      }
    }

    const actions = element('div', 'rrd-toolbar-actions');
    if (!fs.mediaKind || fs.isSvg) {
      const findBtn = element('button', 'rrd-btn');
      findBtn.type = 'button';
      findBtn.title = t('editor.find');
      findBtn.append(actionIcon('search'), t('editor.find'));
      findBtn.onclick = () => this.toggleFind(!fs.findOpen);
      this.findToggleBtn = findBtn;
      actions.append(findBtn);
    } else {
      this.findToggleBtn = null;
    }

    const copyBtn = element('button', 'rrd-btn');
    copyBtn.type = 'button';
    copyBtn.title = t('inspector.copyPath');
    copyBtn.append(icon('copy'));
    copyBtn.onclick = () => void copyEditorPath(fs.fullPath);
    actions.append(copyBtn);

    if (fs.inWorkspace) {
      const openBtn = element('button', 'rrd-btn');
      openBtn.type = 'button';
      openBtn.title = t('radar.openInCode');
      openBtn.append(actionIcon('file-code'), t('radar.openInCode'));
      openBtn.onclick = () => this.onOpenInCode?.(fs.fullPath);
      actions.append(openBtn);
    }

    bar.append(seg, actions);
    return bar;
  }

  buildFindBar() {
    const bar = element('div', 'rrd-find-bar hidden');
    const input = element('input', 'rrd-find-input');
    input.type = 'search';
    input.placeholder = t('rightDrawer.searchInFile');
    input.autocomplete = 'off';
    input.spellcheck = false;
    const count = element('span', 'rrd-find-count', '');
    const prev = element('button', 'rrd-icon-btn');
    prev.type = 'button';
    prev.setAttribute('aria-label', t('common.previous'));
    prev.append(icon('chevron-left'));
    const next = element('button', 'rrd-icon-btn');
    next.type = 'button';
    next.setAttribute('aria-label', t('common.next'));
    next.append(icon('chevron-right'));

    input.addEventListener('input', () => {
      this.fileState.findQuery = input.value;
      this.runFind(0);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.stepFind(e.shiftKey ? -1 : 1);
      }
    });
    prev.onclick = () => this.stepFind(-1);
    next.onclick = () => this.stepFind(1);

    bar.append(input, count, prev, next);
    this.findBarEl = bar;
    this.findInputEl = input;
    this.findCountEl = count;
    return bar;
  }

  toggleFind(open) {
    if (!this.fileState) return;
    this.fileState.findOpen = Boolean(open);
    this.findBarEl?.classList.toggle('hidden', !this.fileState.findOpen);
    this.findToggleBtn?.classList.toggle('active', this.fileState.findOpen);
    if (this.fileState.findOpen) {
      if (this.fileState.mode !== 'code') {
        this.fileState.mode = 'code';
        this.paintFileContent();
      }
      this.findInputEl?.focus();
      this.findInputEl?.select();
    } else {
      this.fileState.findQuery = '';
      if (this.findInputEl) this.findInputEl.value = '';
      this.runFind(0);
    }
  }

  runFind(startIdx = 0) {
    const fs = this.fileState;
    if (!fs || !this.codeTableEl) return;
    const q = fs.findQuery.trim().toLowerCase();
    fs.matches = [];
    const lines = this.codeTableEl.querySelectorAll('.rrd-code-line');
    const lns = this.codeTableEl.querySelectorAll('.rrd-code-ln');
    lines.forEach((el, idx) => {
      const hit = Boolean(q && el.textContent.toLowerCase().includes(q));
      el.classList.toggle('is-match', hit);
      el.classList.remove('is-match-current');
      lns[idx]?.classList.toggle('is-match', hit);
      lns[idx]?.classList.remove('is-match-current');
      if (hit) fs.matches.push(idx);
    });
    fs.matchIdx = fs.matches.length ? Math.max(0, Math.min(startIdx, fs.matches.length - 1)) : -1;
    this.highlightCurrentMatch();
  }

  stepFind(delta) {
    const fs = this.fileState;
    if (!fs || !fs.matches.length) return;
    fs.matchIdx = (fs.matchIdx + delta + fs.matches.length) % fs.matches.length;
    this.highlightCurrentMatch();
  }

  highlightCurrentMatch() {
    const fs = this.fileState;
    if (!fs || !this.codeTableEl) return;
    const lines = this.codeTableEl.querySelectorAll('.rrd-code-line');
    const lns = this.codeTableEl.querySelectorAll('.rrd-code-ln');
    lines.forEach((el, idx) => {
      const cur = idx === fs.matches[fs.matchIdx];
      el.classList.toggle('is-match-current', cur);
      lns[idx]?.classList.toggle('is-match-current', cur);
    });
    if (this.findCountEl) {
      this.findCountEl.textContent = fs.findQuery.trim()
        ? (fs.matches.length ? `${fs.matchIdx + 1}/${fs.matches.length}` : '0')
        : '';
    }
    if (fs.matchIdx >= 0) {
      lines[fs.matches[fs.matchIdx]]?.scrollIntoView({ block: 'center', behavior: 'auto' });
    }
  }

  async loadFileDiff(token) {
    const fs = this.fileState;
    if (!fs?.relPath || !this.fileContentHost) return;
    this.fileContentHost.replaceChildren(element('div', 'rrd-state-msg', t('common.loading')));
    try {
      const params = new URLSearchParams({ path: fs.relPath, mode: 'head' });
      const res = await api(`/api/workspace/git/diff?${params.toString()}`);
      if (token !== this.reqToken) return;
      fs.diffText = res.diff || '';
      fs.diffError = '';
    } catch (err) {
      if (token !== this.reqToken) return;
      fs.diffText = '';
      fs.diffError = err.message || '';
    }
    this.paintFileContent();
  }

  paintFileContent() {
    const fs = this.fileState;
    if (!fs || !this.fileContentHost) return;
    this.disposeMedia();
    if (fs.mode === 'preview' && fs.mediaKind) {
      this.codeTableEl = null;
      this.fileContentHost.classList.remove('rrd-body-enter');
      void this.fileContentHost.offsetWidth;
      this.fileContentHost.classList.add('rrd-body-enter');
      const galleryInfo = fs.mediaKind === 'image' ? this.collectImageGallery(fs.fullPath) : {};
      this.mediaHandle = mountMediaViewer(this.fileContentHost, {
        url: fs.mediaUrl,
        filePath: fs.fullPath,
        ...galleryInfo,
        onNavigate: (nextPath) => {
          const cur = this.current();
          if (cur && cur.type === 'file') {
            cur.fullPath = nextPath;
            cur.preferDiff = false;
            this.renderCurrent();
          } else {
            this.openFile(nextPath);
          }
        },
      });
      return;
    }
    if (fs.mode === 'preview' && fs.isMarkdown) {
      this.codeTableEl = null;
      this.fileContentHost.classList.remove('rrd-body-enter');
      void this.fileContentHost.offsetWidth;
      this.fileContentHost.classList.add('rrd-body-enter');
      renderTextDocument(this.fileContentHost, fs.content || '', fs.fullPath);
      return;
    }
    if (fs.mode === 'diff') {
      const wrap = element('div', 'rrd-diff-wrap rrd-body-enter');
      if (fs.diffError) wrap.append(element('div', 'rrd-state-msg', fs.diffError));
      else wrap.append(renderUnifiedDiff(fs.diffText || ''));
      this.codeTableEl = null;
      this.fileContentHost.replaceChildren(wrap);
      return;
    }
    if (fs.binary) {
      this.codeTableEl = null;
      this.fileContentHost.replaceChildren(element('div', 'rrd-state-msg', t('editor.binaryNotice')));
      return;
    }
    const wrap = element('div', 'rrd-code-wrap rrd-body-enter');
    const table = element('div', 'rrd-code-table');
    const highlighted = fs.content ? highlightCode(fs.content, fs.language) : '';
    const htmlLines = highlighted.split('\n');
    const frag = document.createDocumentFragment();
    for (let i = 0; i < htmlLines.length; i += 1) {
      frag.append(element('div', 'rrd-code-ln', String(i + 1)));
      const codeLine = element('div', 'rrd-code-line');
      // agent-lint-ignore sec-no-unsafe-html: highlightCode escapes file text safely
      codeLine.innerHTML = htmlLines[i] || ' ';
      frag.append(codeLine);
    }
    table.append(frag);
    wrap.append(table);
    this.codeTableEl = table;
    this.fileContentHost.replaceChildren(wrap);
    if (fs.findQuery.trim()) this.runFind(Math.max(0, fs.matchIdx));
  }

  buildRelatedFilesFooter(fullPath) {
    const nodeId = fileNodeId(fullPath);
    const snap = this.snapshot;
    const related = (snap?.edges || []).filter((e) => e.source === nodeId || e.target === nodeId);
    const wrap = element('details', 'rrd-related');
    if (!related.length) {
      wrap.classList.add('hidden');
      return wrap;
    }
    wrap.append(element('summary', '', `${t('rightDrawer.relatedAgents')} (${related.length})`));
    const list = element('div', 'rrd-related-list');
    for (const edge of related.slice(0, 20)) {
      const otherId = edge.source === nodeId ? edge.target : edge.source;
      const other = (snap?.nodes || []).find((n) => n.id === otherId);
      if (!other) continue;
      list.append(this.makeNodeRow(other, `${kindLabel(other.kind)} · ${edgeLabel(edge.kind)}${edge.weight > 1 ? ` ×${edge.weight}` : ''}`, true));
    }
    wrap.append(list);
    return wrap;
  }

  renderSessionEntry(node) {
    const { pane } = this;
    const nodes = [];
    const id = node.id.replace(/^sess:/, '');
    const snap = this.snapshot;
    const live = snap?.sessions?.find((s) => s.id === id);
    const s = live || node;
    this.setHeader('bot', 'tool', s.title || node.label || id, s.workspacePath || '');

    nodes.push(agentTag(id, s.provider, [live?.active ? phaseLabel(s.phase) : t('stations.noActivityNow'), originLabel(s.origin)].filter(Boolean).join(' · '), s.model));

    const actionsRow = element('div', 'rrd-toolbar-actions');
    const chatBtn = element('button', 'rrd-btn');
    chatBtn.type = 'button';
    chatBtn.append(actionIcon('message'), t('rightDrawer.openChat'));
    chatBtn.onclick = () => this.onOpenChat?.(id);
    actionsRow.append(chatBtn);
    nodes.push(actionsRow);

    if (live?.active && live.currentAction) {
      const card = element('div', 'radar-card');
      const lbl = element('small', 'muted radar-event-verb');
      lbl.append(actionIcon(phaseIcon(live.phase)), t('detail.now'));
      card.append(lbl, element('div', 'radar-mono', actionNow(live)));
      nodes.push(card);
    }

    nodes.push(factList([
      [t('detail.folder'), live?.workspacePath],
      [t('detail.model'), live?.model],
      [t('detail.process'), live?.pid ? live.processAlive === false ? t('detail.ended', { pid: live.pid }) : String(live.pid) : ''],
      [t('detail.start'), live?.startedAtMs ? new Date(live.startedAtMs).toLocaleString() : ''],
    ]));

    const children = (snap?.sessions || []).filter((c) => c.parentSessionId === id);
    if (children.length) {
      const sec = element('div', 'rrd-section');
      const h = sectionHead(actionIcon('bot'), t('detail.delegated', { count: children.length }));
      sec.append(h);
      for (const c of children) {
        const cn = (snap?.nodes || []).find((n) => n.id === `sess:${c.id}`) || { id: `sess:${c.id}`, kind: 'subagent', label: c.title, provider: c.provider, model: c.model };
        sec.append(this.makeNodeRow(cn, [modelLabel(c.model) || providerMeta(c.provider).label, phaseLabel(c.phase)].join(' · '), true));
      }
      nodes.push(sec);
    }

    if (live?.usage) {
      const sec = element('div', 'rrd-section');
      const h = sectionHead(actionIcon('layers'), 'Tokens');
      sec.append(h, factList([
        [t('metrics.total'), fmtTokens(live.usage.totalTokens)],
        [t('detail.newInput'), fmtTokens(live.usage.inputTokens)],
        [t('detail.output'), fmtTokens(live.usage.outputTokens)],
        [t('detail.cacheRead'), fmtTokens(live.usage.cacheReadTokens)],
      ]));
      nodes.push(sec);
    }

    pane.paint(nodes);

    void pane.follow('commands', {
      head: () => sectionHead(actionIcon('terminal'), t('drawer.terminalsTitle')),
      ask: () => api(`/api/workspace/terminals?sessionId=${encodeURIComponent(id)}`),
      rows: (res) => (res?.processes || []).slice(0, 20).map((p, idx) => {
        const item = entering(createTerminalItem(p), idx);
        item.dataset.key = `cmd:${item.dataset.terminal}`;
        return item;
      }),
    });
    void pane.follow('files', {
      head: () => sectionHead(actionIcon('file'), t('rightDrawer.touchedFiles')),
      ask: () => api(`/api/radar/session/${encodeURIComponent(id)}`),
      rows: (detail) => this.touchedRows(detail.fileTouches || []),
      failed: t('detail.filesFailed'),
    });
  }

  touchedRows(touches) {
    this.sessionImages = touches
      .filter((ft) => mediaKindFor(ft.filePath) === 'image')
      .map((ft) => ({ path: ft.filePath, seenMs: ft.lastSeenMs }));
    if (!touches.length) return [element('p', 'muted', t('rightDrawer.noTouchedFiles'))];
    return touches.slice(0, 60).map((ft, idx) => {
      const act = nodeAction({ kind: 'file', label: ft.filePath, fullPath: ft.filePath }, new Set([ft.action]));
      const btn = entering(element('button', 'rrd-row-btn'), idx);
      btn.type = 'button';
      const top = element('div', 'rrd-row-top');
      top.append(actionIcon(act.icon, `tone-${act.tone}`), element('span', 'rrd-row-name radar-mono', baseName(ft.filePath)));
      btn.append(top, element('span', 'rrd-row-meta', `${edgeLabel(ft.action)} ×${ft.touchCount} · ${ago(ft.lastSeenMs)} · ${ft.filePath}`));
      btn.onclick = () => this.openFile(ft.filePath, { preferDiff: ft.action === 'edit' || ft.action === 'write', push: true });
      return btn;
    });
  }

  renderWorkspaceEntry(node) {
    const { pane } = this;
    const nodes = [];
    this.setHeader('folder', 'tool', node.label || baseName(node.workspacePath), node.workspacePath || '');
    const snap = this.snapshot;
    const normWs = fileKey(node.workspacePath || '');
    const sessions = (snap?.sessions || []).filter((s) => fileKey(s.workspacePath || '') === normWs);

    if (sessions.length) {
      const sec = element('div', 'rrd-section');
      const h = sectionHead(actionIcon('bot'), `${t('kpi.agents')} (${sessions.length})`);
      sec.append(h);
      for (const s of sessions.slice(0, 20)) {
        const sn = (snap?.nodes || []).find((n) => n.id === `sess:${s.id}`) || { id: `sess:${s.id}`, kind: 'session', label: s.title, provider: s.provider, model: s.model };
        sec.append(this.makeNodeRow(sn, `${s.active ? phaseLabel(s.phase) : t('detail.inactive')} · ${ago(s.lastActivityMs)}`, true));
      }
      nodes.push(sec);
    }

    pane.paint(nodes);

    void pane.follow('git', {
      head: () => sectionHead(actionIcon('pencil'), t('rightDrawer.gitChanges')),
      ask: () => api(`/api/workspace/changes?workspace=${encodeURIComponent(node.workspacePath || '')}`),
      rows: (res) => {
        const files = res?.files || [];
        if (res?.isRepo === false) return [element('p', 'muted', t('git.notRepo'))];
        if (!files.length) return [element('p', 'muted', t('drawer.changesEmpty'))];
        return files.slice(0, 50).map((f, idx) => {
          const acc = entering(createFileAccordion(f, S.userExpandedFilePaths.has(f.path), {
            base: res.workspacePath,
            onOpenFile: () => this.openFile(absoluteChangePath(f, res.workspacePath), { push: true }),
          }), idx);
          acc.dataset.key = `git:${f.path}`;
          return acc;
        });
      },
      failed: t('git.changesFailed'),
      whole: true,
    });
  }

  renderGenericNodeEntry(node) {
    const snap = this.snapshot;
    const found = (snap?.nodes || []).find((n) => n.id === node.id);
    // Out of the graph, what the node said when it was opened is old: only a call still open says that it runs.
    const running = !found && (snap?.recentEvents || []).some((ev) => isRunning(ev) && `cmd:${ev.sessionId}::${ev.commandSummary}` === node.id);
    const current = found || { ...node, running, active: running };
    const act = nodeAction(current, nodeOps(snap?.edges).get(node.id));
    this.setHeader(act.icon, act.tone, nodeName(current), kindLabel(node.kind));

    const nodes = [];
    if (node.kind === 'command') {
      nodes.push(element('div', 'radar-mono radar-card', commandText(node)));
    } else if (node.fullPath) {
      nodes.push(element('div', 'radar-mono radar-card', node.fullPath));
    }
    nodes.push(factList([
      [t('detail.state'), current.running ? t('detail.runningSince', { time: elapsed(Date.now() - current.lastActivityMs) }) : current.active ? t('detail.recent') : t('detail.finished')],
      [t('detail.lastActivity'), current.lastActivityMs ? ago(current.lastActivityMs) : ''],
      [t('detail.times'), current.eventCount ? String(current.eventCount) : ''],
    ]));
    if (current.collision) nodes.push(element('p', 'tone-del', t('detail.collisionNote')));

    const related = (snap?.edges || []).filter((e) => e.source === node.id || e.target === node.id);
    if (related.length) {
      const sec = element('div', 'rrd-section');
      const h = sectionHead(actionIcon('layers'), t('detail.related'));
      sec.append(h);
      for (const edge of related.slice(0, 30)) {
        const otherId = edge.source === node.id ? edge.target : edge.source;
        const other = (snap?.nodes || []).find((n) => n.id === otherId);
        if (other) sec.append(this.makeNodeRow(other, `${kindLabel(other.kind)} · ${edgeLabel(edge.kind)}${edge.weight > 1 ? ` ×${edge.weight}` : ''}`, true));
      }
      nodes.push(sec);
    }
    this.pane.paint(nodes);
  }

  makeNodeRow(node, metaText, push = false) {
    const btn = element('button', 'rrd-row-btn');
    btn.type = 'button';
    const top = element('div', 'rrd-row-top');
    if (node.kind === 'session' || node.kind === 'subagent') {
      top.append(agentMark(node.id, node.provider, { live: true, helper: node.kind === 'subagent' }), element('span', 'rrd-row-name', node.label), modelChip(node.model));
    } else {
      const act = nodeAction(node, nodeOps(this.snapshot?.edges).get(node.id));
      top.append(actionIcon(act.icon, `tone-${act.tone}`), element('span', 'rrd-row-name', nodeName(node)));
    }
    btn.append(top, element('span', 'rrd-row-meta', metaText));
    btn.onclick = () => {
      this.onFocusNode?.(node.id);
      this.openNode(node, { push });
    };
    return btn;
  }
}
