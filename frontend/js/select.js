/**
 * <swe-select> — a native-like, app-styled dropdown.
 *
 * The app shell keeps building plain <option> children (so its render code and the delegated
 * `change` handlers are untouched), and this element turns them into a styled trigger + menu.
 * The menu renders in the top layer (Popover API) so it is never clipped by a rounded parent,
 * an overflow container, or the control's own border-radius.
 */
import { element, icon } from './dom.js';

const isOption = (node) => node && node.nodeType === 1 && node.tagName === 'OPTION';

class SweSelect extends HTMLElement {
  static get observedAttributes() { return ['disabled', 'aria-label']; }

  constructor() {
    super();
    this._options = [];
    this._items = [];
    this._built = false;
    this._open = false;
    this._active = -1;
    this._explicit = false;
    this._value = '';
    this._currentValue = '';
    this._onDocPointer = (event) => {
      if (!this._open) return;
      if (this.contains(event.target)) return;
      this.close();
    };
    // The search box attaches its own keydown handler, so skip the element-level one for those events.
    this._onKey = (event) => { if (event.target === this._filter) return; this._handleKey(event); };
    this._onViewport = () => { if (this._open) this._positionMenu(); };
  }

  connectedCallback() {
    // Re-attach on reconnect: moving a <swe-select> (e.g. into the drawer) fires disconnect + connect.
    if (this._built) { this._listen(); return; }
    this._built = true;
    this.classList.add('swe-select');

    this._trigger = element('button', 'swe-select-trigger');
    this._trigger.type = 'button';
    this._trigger.setAttribute('aria-haspopup', 'listbox');
    this._trigger.setAttribute('aria-expanded', 'false');
    this._trigger.setAttribute('aria-label', this.getAttribute('aria-label') || '');
    this._label = element('span', 'swe-select-label');
    this._chevron = icon('chevron-down', 'swe-select-chevron');
    this._trigger.append(this._label, this._chevron);

    this._menu = element('div', 'swe-select-menu');
    this._menu.setAttribute('role', 'listbox');
    this._menu.tabIndex = -1;
    this._popover = typeof this._menu.showPopover === 'function';
    if (this._popover) this._menu.setAttribute('popover', 'auto');
    else this._menu.classList.add('hidden');

    // Element.prototype.append (super.append): keeps the internal nodes out of the option filter.
    super.append(this._trigger, this._menu);

    // Optional search box + "use typed value" behaviour (searchable attribute): a searchable combobox.
    this._searchable = this.hasAttribute('searchable');
    this._query = '';
    this._visible = [];
    if (this._searchable) {
      const box = element('div', 'swe-select-filter-box');
      this._filter = element('input', 'swe-select-filter');
      this._filter.type = 'text';
      this._filter.autocomplete = 'off';
      this._filter.placeholder = this.getAttribute('search-placeholder') || 'Buscar…';
      this._filter.addEventListener('input', () => { this._query = this._filter.value; this._render(); this._setActive(0); });
      this._filter.addEventListener('click', (event) => event.stopPropagation());
      this._filter.addEventListener('keydown', (event) => this._handleKey(event));
      box.append(this._filter);
      this._menu.append(box);
    }
    this._optionsRoot = element('div', 'swe-select-options');
    this._menu.append(this._optionsRoot);

    this._trigger.addEventListener('click', (event) => { event.stopPropagation(); this.toggle(); });
    this.addEventListener('keydown', this._onKey);
    this._listen();

    this._collect();
    this._reflectDisabled();
    this._render();
  }

  disconnectedCallback() { this._unlisten(); }

  _listen() {
    if (this._listening) return;
    this._listening = true;
    document.addEventListener('pointerdown', this._onDocPointer, true);
    window.addEventListener('resize', this._onViewport);
    window.addEventListener('scroll', this._onViewport, true);
  }

  _unlisten() {
    if (!this._listening) return;
    this._listening = false;
    document.removeEventListener('pointerdown', this._onDocPointer, true);
    window.removeEventListener('resize', this._onViewport);
    window.removeEventListener('scroll', this._onViewport, true);
  }

  /* ---- Public API mirroring the parts of <select> the shell uses ---- */

  get value() { return this._currentValue != null && this._currentValue !== '' ? this._currentValue : (this._explicit ? this._value : ''); }
  set value(next) { this._explicit = true; this._value = next == null ? '' : String(next); if (this._built) this._render(); }

  get disabled() { return this.hasAttribute('disabled'); }
  set disabled(next) { if (next) this.setAttribute('disabled', ''); else this.removeAttribute('disabled'); }

  attributeChangedCallback(name) {
    if (name === 'aria-label' && this._trigger) this._trigger.setAttribute('aria-label', this.getAttribute('aria-label') || '');
    this._reflectDisabled();
  }

  /* Options are appended by the shell; intercept so the trigger/menu are never overwritten. */
  append(...nodes) { this._addOptions(nodes); }
  prepend(...nodes) { this._addOptions(nodes); }
  replaceChildren(...nodes) { this._clearOptions(); this._addOptions(nodes); }

  _addOptions(nodes) {
    for (const node of nodes) if (isOption(node)) super.append(node);
    this._collect();
    if (this._built) this._render();
  }

  _clearOptions() {
    for (const node of this._options) node.remove();
    this._options = [];
  }

  _collect() {
    this._options = Array.from(this.children).filter(isOption);
    for (const option of this._options) option.hidden = true;
  }

  _reflectDisabled() {
    if (!this._trigger) return;
    this._trigger.disabled = this.disabled;
    this.classList.toggle('disabled', this.disabled);
    if (this.disabled) this.close();
  }

  _selectedOption() {
    if (this._explicit && this._value !== '') {
      const match = this._options.find((option) => option.value === this._value);
      if (match) return match;
    }
    return this._options.find((option) => option.selected) || this._options[0] || null;
  }

  _render() {
    if (!this._trigger || !this._optionsRoot) return;
    const selected = this._selectedOption();
    this._currentValue = selected ? selected.value : (this._explicit ? this._value : '');
    this._label.textContent = selected ? selected.textContent : (this._explicit ? this._value : '');
    this._label.classList.toggle('placeholder', !selected && !this._explicit);

    const query = (this._query || '').trim().toLowerCase();
    this._visible = [];
    for (const option of this._options) {
      if (query && !`${option.textContent} ${option.value}`.toLowerCase().includes(query)) continue;
      this._visible.push({ kind: 'option', option });
    }
    const typed = (this._filter?.value || '').trim();
    if (this._searchable && typed && !this._options.some((option) => option.value.toLowerCase() === typed.toLowerCase())) {
      this._visible.push({ kind: 'custom', value: typed });
    }

    this._optionsRoot.replaceChildren();
    this._items = this._visible.map((entry, index) => {
      const item = element('button', 'swe-select-option');
      item.type = 'button';
      item.tabIndex = -1;
      item.setAttribute('role', 'option');
      if (entry.kind === 'custom') {
        item.classList.add('swe-select-option-custom');
        item.dataset.value = entry.value;
        item.textContent = `Usar «${entry.value}»`;
        item.addEventListener('click', (event) => { event.stopPropagation(); this._commitValue(entry.value); });
      } else {
        const { option } = entry;
        item.dataset.value = option.value;
        item.textContent = option.textContent;
        if (option.disabled) item.disabled = true;
        if (option === selected) { item.classList.add('selected'); item.setAttribute('aria-selected', 'true'); }
        item.addEventListener('click', (event) => { event.stopPropagation(); this._choose(option); });
      }
      item.addEventListener('pointerenter', () => this._setActive(index));
      this._optionsRoot.append(item);
      return item;
    });
    if (this._open) {
      const selectedIndex = this._visible.findIndex((entry) => entry.kind === 'option' && entry.option === selected);
      this._setActive(selectedIndex >= 0 ? selectedIndex : 0);
    }
  }

  _choose(option) {
    if (option.disabled) return;
    for (const candidate of this._options) candidate.selected = candidate === option;
    this._commitValue(option.value);
  }

  _commitValue(value) {
    this._explicit = true;
    this._value = value == null ? '' : String(value);
    this._render();
    this.close();
    this._trigger.focus();
    this.dispatchEvent(new Event('change', { bubbles: true }));
  }

  toggle() { this._open ? this.close() : this.open(); }

  open() {
    if (this._open || this.disabled) return;
    if (!this._options.length && !this._searchable) return;
    for (const other of document.querySelectorAll('swe-select.open')) if (other !== this) other.close();
    this._open = true;
    this.classList.add('open');
    this._query = '';
    if (this._filter) this._filter.value = '';
    this._render();
    if (this._popover) { try { this._menu.showPopover(); } catch { /* already shown */ } }
    else this._menu.classList.remove('hidden');
    this._trigger.setAttribute('aria-expanded', 'true');
    this._positionMenu();
    if (this._searchable && this._filter) { this._filter.focus(); this._setActive(-1); }
    else this._setActive(Math.max(0, this._visible.findIndex((entry) => entry.kind === 'option' && entry.option === this._selectedOption())));
  }

  close() {
    if (!this._open) return;
    this._open = false;
    this.classList.remove('open');
    this._query = '';
    if (this._filter) this._filter.value = '';
    if (this._popover) { try { this._menu.hidePopover(); } catch { /* already hidden */ } }
    else this._menu.classList.add('hidden');
    this._trigger.setAttribute('aria-expanded', 'false');
    this._setActive(-1);
  }

  _positionMenu() {
    const rect = this._trigger.getBoundingClientRect();
    const menu = this._menu;
    menu.style.minWidth = `${Math.round(Math.max(rect.width, 150))}px`;
    // Open on the side with more room and cap the height to it, so it never opens into a space too small.
    const spaceBelow = window.innerHeight - rect.bottom - 8;
    const spaceAbove = rect.top - 8;
    const preferBelow = spaceBelow >= spaceAbove;
    menu.style.maxHeight = `${Math.max(80, Math.min(300, preferBelow ? spaceBelow : spaceAbove))}px`;
    // Touch the trigger's edge (no overlap): the rounded corners stay visible.
    const height = menu.offsetHeight || 0;
    const top = preferBelow ? rect.bottom : Math.max(8, rect.top - height);
    const maxLeft = window.innerWidth - menu.offsetWidth - 8;
    const left = Math.min(Math.max(8, rect.left), Math.max(8, maxLeft));
    menu.dataset.placement = preferBelow ? 'bottom' : 'top';
    menu.style.top = `${Math.round(top)}px`;
    menu.style.left = `${Math.round(left)}px`;
  }

  _setActive(index) {
    if (!this._items.length) { this._active = -1; return; }
    const clamped = Math.max(-1, Math.min(this._items.length - 1, index));
    this._active = clamped;
    this._items.forEach((item, i) => item.classList.toggle('active', i === clamped));
    const active = this._items[clamped];
    if (active && this._open) active.scrollIntoView({ block: 'nearest' });
  }

  _handleKey(event) {
    if (this.disabled) return;
    const openKeys = ['ArrowDown', 'ArrowUp', 'Enter', ' '];
    if (!this._open) {
      if (openKeys.includes(event.key)) { event.preventDefault(); this.open(); }
      return;
    }
    switch (event.key) {
      case 'ArrowDown': event.preventDefault(); this._setActive(Math.min(this._items.length - 1, this._active + 1)); break;
      case 'ArrowUp': event.preventDefault(); this._setActive(Math.max(0, this._active - 1)); break;
      case 'Home': event.preventDefault(); this._setActive(0); break;
      case 'End': event.preventDefault(); this._setActive(this._items.length - 1); break;
      case 'Enter': {
        event.preventDefault();
        const entry = this._visible[this._active];
        if (entry) { if (entry.kind === 'custom') this._commitValue(entry.value); else this._choose(entry.option); }
        break;
      }
      case 'Escape': event.preventDefault(); this.close(); this._trigger.focus(); break;
      case 'Tab': this.close(); break;
      default: break;
    }
  }
}

if (typeof customElements !== 'undefined' && !customElements.get('swe-select')) {
  customElements.define('swe-select', SweSelect);
}

/** Build a <swe-select> for the shell, mirroring `element('select', className)`. */
export function selectElement(className) {
  const node = document.createElement('swe-select');
  if (className) node.className = className;
  return node;
}
