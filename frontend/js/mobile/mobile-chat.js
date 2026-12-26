/**
 * Mobile Live Chat Feed renderer (SRP: provider/project filters, collapsible ThinkingSummary
 * & ToolEvent disclosures, sanitized expansion for truncated entries, and smart auto-scroll).
 */
import { formatRelativeTime, providerLogoPath } from './mobile-radar.js';
import { t } from '../i18n.js';

const PROVIDER_NAMES = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
  gemini_cli: 'Gemini',
  copilot: 'Copilot',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  orchestrator: 'AsteroIDE',
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

export class MobileChatView {
  constructor({ providersNode, projectsNode, streamNode, jumpBtn, onExpandFull }) {
    this.providersNode = providersNode;
    this.projectsNode = projectsNode;
    this.streamNode = streamNode;
    this.jumpBtn = jumpBtn;
    this.onExpandFull = onExpandFull;
    this.selectedProvider = '';
    this.selectedProject = '';
    this.events = [];
    this.expandedCache = new Map();
    this.stickToBottom = true;

    this.streamNode.addEventListener('scroll', () => {
      const gap = this.streamNode.scrollHeight - this.streamNode.scrollTop - this.streamNode.clientHeight;
      this.stickToBottom = gap < 64;
      if (this.stickToBottom) {
        this.jumpBtn.classList.add('hidden');
      }
    }, { passive: true });

    this.jumpBtn.addEventListener('click', () => {
      this.stickToBottom = true;
      this.jumpBtn.classList.add('hidden');
      this.scrollToBottom();
    });
  }

  renderSkeleton() {
    this.streamNode.replaceChildren();
    for (let i = 0; i < 4; i += 1) {
      const card = el('div', 'm-skeleton-card');
      card.append(el('div', 'm-skeleton-line w-40'), el('div', 'm-skeleton-line w-85'));
      this.streamNode.append(card);
    }
  }

  setSnapshot(feed) {
    const incoming = Array.isArray(feed?.events) ? feed.events : [];
    // Snapshot arrives newest-first or chronological; normalize oldest -> newest for chat reading.
    this.events = [...incoming].sort((a, b) => (a.timestamp - b.timestamp) || (a.seq - b.seq));
    this.renderFilters();
    this.renderMessages(false);
    if (this.stickToBottom) this.scrollToBottom();
  }

  applyDelta(delta) {
    const added = Array.isArray(delta?.events) ? delta.events : [];
    if (!added.length) return;
    const byId = new Map(this.events.map((e) => [e.id, e]));
    for (const ev of added) {
      byId.set(ev.id, ev);
    }
    this.events = [...byId.values()]
      .sort((a, b) => (a.timestamp - b.timestamp) || (a.seq - b.seq))
      .slice(-250);
    this.renderFilters();
    this.renderMessages(true);
  }

  renderFilters() {
    const providers = [...new Set(this.events.map((e) => e.provider).filter(Boolean))].sort();
    const projects = [...new Set(this.events.map((e) => e.project).filter(Boolean))].sort();

    this.renderChipRow(
      this.providersNode,
      [{ id: '', label: t('mobile.allProviders') }, ...providers.map((p) => ({
        id: p,
        label: PROVIDER_NAMES[p] || p,
        logo: providerLogoPath(p),
      }))],
      this.selectedProvider,
      (val) => {
        this.selectedProvider = val;
        this.renderFilters();
        this.renderMessages(false);
        this.scrollToBottom();
      },
    );

    this.renderChipRow(
      this.projectsNode,
      [{ id: '', label: t('mobile.allProjects') }, ...projects.map((p) => ({ id: p, label: p }))],
      this.selectedProject,
      (val) => {
        this.selectedProject = val;
        this.renderFilters();
        this.renderMessages(false);
        this.scrollToBottom();
      },
    );
  }

  renderChipRow(container, items, selected, onSelect) {
    container.replaceChildren(...items.map((item) => {
      const btn = el('button', 'm-chip');
      btn.type = 'button';
      btn.setAttribute('aria-pressed', String(item.id === selected));
      if (item.logo) {
        const img = document.createElement('img');
        img.src = item.logo;
        img.alt = '';
        img.width = 14;
        img.height = 14;
        btn.append(img);
      }
      btn.append(el('span', '', item.label));
      btn.addEventListener('click', () => onSelect(item.id));
      return btn;
    }));
  }

  renderMessages(isIncremental) {
    const filtered = this.events.filter((ev) => {
      if (this.selectedProvider && ev.provider !== this.selectedProvider) return false;
      if (this.selectedProject && ev.project !== this.selectedProject) return false;
      return true;
    });

    if (!filtered.length) {
      const empty = el('div', 'm-empty');
      empty.append(
        el('strong', '', 'Sin mensajes para este filtro'),
        el('span', '', 'Las conversaciones recientes de tus agentes en vivo aparecerán aquí en solo lectura.'),
      );
      this.streamNode.replaceChildren(empty);
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const ev of filtered) {
      fragment.append(this.buildEventNode(ev));
    }
    this.streamNode.replaceChildren(fragment);

    if (this.stickToBottom) {
      this.scrollToBottom();
    } else if (isIncremental) {
      this.jumpBtn.classList.remove('hidden');
    }
  }

  buildEventNode(ev) {
    if (ev.role === 'system' && ev.metadata?.milestone) {
      const code = ev.metadata.milestone;
      const sep = el('div', 'm-milestone', `${t(`feed.milestone.${code}`, null, code)}${ev.content && ev.content !== code ? ` · ${ev.content}` : ''}`);
      sep.setAttribute('role', 'separator');
      return sep;
    }

    const wrap = el('article', 'm-msg');
    wrap.dataset.role = ev.role;

    const meta = el('div', 'm-msg-meta');
    const logo = document.createElement('img');
    logo.className = 'm-provider-logo';
    logo.src = providerLogoPath(ev.provider);
    logo.alt = '';
    logo.width = 14;
    logo.height = 14;

    const author = ev.role === 'user'
      ? 'Usuario'
      : (PROVIDER_NAMES[ev.provider] || ev.provider);
    meta.append(
      logo,
      el('span', 'm-msg-author', author),
      el('span', '', ev.project ? `· ${ev.project}` : ''),
      el('span', '', formatRelativeTime(ev.timestamp)),
    );
    wrap.append(meta);

    if (ev.role === 'thinking_summary') {
      wrap.append(this.buildThinkingBlock(ev));
      return wrap;
    }

    if (ev.role === 'tool_event') {
      wrap.append(this.buildToolBlock(ev));
      return wrap;
    }

    const text = this.expandedCache.get(ev.id) ?? ev.content ?? '';
    const body = el('div', 'm-msg-body', text);
    wrap.append(body);

    if (ev.isTruncated && !this.expandedCache.has(ev.id)) {
      const btn = el('button', 'm-expand-btn', `Ver mensaje completo (${Math.round((ev.fullBytes || 0) / 1024)} KB)`);
      btn.type = 'button';
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.textContent = 'Cargando…';
        const full = await this.onExpandFull?.(ev.id);
        if (typeof full === 'string') {
          this.expandedCache.set(ev.id, full);
          body.textContent = full;
          btn.remove();
        } else {
          btn.textContent = 'No disponible en memoria';
        }
      });
      wrap.append(btn);
    }

    return wrap;
  }

  buildThinkingBlock(ev) {
    const details = el('details', 'm-disclosure');
    const summary = el('summary');
    summary.append(
      el('span', 'm-disclosure-summary-main', 'Resumen de razonamiento'),
      el('span', '', 'Ver'),
    );
    const body = el('div', 'm-disclosure-body', ev.content || 'Sin detalle.');
    details.append(summary, body);
    return details;
  }

  buildToolBlock(ev) {
    const tool = ev.metadata?.tool;
    const prog = ev.metadata?.mcpProgress;
    const label = tool?.name || 'Herramienta';
    const target = tool?.target || tool?.command || '';
    const status = prog
      ? `${Math.round(prog.progress)}${prog.total ? `/${Math.round(prog.total)}` : ''}`
      : (tool?.status ? ` (${tool.status})` : '');
    const details = el('details', 'm-disclosure');
    const summary = el('summary');
    summary.append(
      el('span', 'm-disclosure-summary-main', `${label}${target ? ` · ${target}` : ''}`),
      el('span', '', status.trim() || 'Detalle'),
    );
    const body = el('div', 'm-disclosure-body');
    if (ev.content) body.append(el('div', '', ev.content));
    if (tool?.command) body.append(el('pre', 'm-disclosure-code', tool.command));
    else if (tool?.target) body.append(el('pre', 'm-disclosure-code', tool.target));
    details.append(summary, body);
    return details;
  }

  scrollToBottom() {
    window.requestAnimationFrame(() => {
      this.streamNode.scrollTop = this.streamNode.scrollHeight;
    });
  }
}
