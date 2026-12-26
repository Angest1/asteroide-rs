/** Shared read-only UI state (SRP: data only, no rendering). */
import { $, element, safeStorage } from './dom.js';

export function currentWorkspace() {
  return S.workspacePath || '';
}

export function persistSession() {
  const payload = {
    sessionId: S.selectedSessionId || '',
    centerView: S.centerView,
    tab: S.activeTab,
    drawer: !$('#drawer')?.classList.contains('hidden'),
    sidebarView: S.sidebarView,
    editorFiles: S.editorTabs.map((tab) => tab.path),
    activeFile: S.activeEditorPath,
  };
  safeStorage('set', S.SESSION_KEY, JSON.stringify(payload), 'session');
}

export function clearSession() {
  safeStorage('remove', S.SESSION_KEY, undefined, 'session');
}

export function readReloadSession() {
  let navType = 'navigate';
  try {
    const entries = typeof performance.getEntriesByType === 'function' ? performance.getEntriesByType('navigation') : [];
    if (entries && entries[0]) navType = entries[0].type;
    else if (performance.navigation) navType = performance.navigation.type === 1 ? 'reload' : 'navigate';
  } catch { /* older engines */ }
  const hardReload = safeStorage('get', S.RELOAD_INTENT_KEY, undefined, 'session') === 'hard';
  safeStorage('remove', S.RELOAD_INTENT_KEY, undefined, 'session');
  if (navType !== 'reload' || hardReload) {
    clearSession();
    return null;
  }
  try {
    const parsed = JSON.parse(safeStorage('get', S.SESSION_KEY, undefined, 'session') || 'null');
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export const S = {
  PROVIDER_NAMES: {
    claude: 'Claude Code',
    codex: 'Codex',
    antigravity: 'Antigravity',
    gemini: 'Gemini',
    gemini_cli: 'Gemini CLI',
    opencode: 'OpenCode',
    cursor: 'Cursor',
    copilot: 'Copilot',
  },
  workspacePath: '',
  detectedWorkspaces: [],
  radarSnapshot: null,
  radarSources: [],
  selectedSessionId: '',
  selectedNode: null,
  selectedSessionDetail: null,
  selectedSessionError: false,
  centerView: 'graph',
  sidebarView: 'conversations',
  activeTab: 'metrics',
  conversationSearch: '',
  conversationFilter: 'all',
  picking: false,
  logBuffer: [],
  workspaceChanges: { files: [], totalFiles: 0, totalAdditions: 0, totalDeletions: 0 },
  workspaceTerminals: [],
  userExpandedFilePaths: new Set(),
  openTerminals: new Set(),
  SESSION_KEY: 'asteroide-ro-session',
  RELOAD_INTENT_KEY: 'asteroide-reload-intent',
  openProjects: new Set(),
  treeDirCache: new Map(),
  treeOpenFolders: new Set(),
  treeCacheKey: null,
  treeRootError: '',
  treeRenderToken: 0,
  treeShowChangedOnly: false,
  treeRootCollapsed: safeStorage('get', 'swe.tree.root.collapsed') === '1',
  treeFileCount: { key: '', value: 0, at: 0 },
  treeFileCountLoading: false,
  treeDirPending: new Map(),
  treeListAnimator: undefined,
  gitListAnimator: undefined,
  gitTreeStatus: null,
  gitTreeFetchedAt: 0,
  gitRenderToken: 0,
  gitGroupOpen: new Map(),
  gitState: null,
  gitGraphVisible: true,
  gitGraphRequest: 0,
  gitGraphLimit: 100,
  gitGraphExpanded: new Set(),
  gitGraphFileRequests: new Map(),
  contextMenuNode: null,
  editorTabs: [],
  activeEditorPath: null,
  editorHighlightTimer: null,
  pinnedTabPaths: new Set(),
  closedEditorTabsHistory: [],
  editorDiffToken: 0,
  editorFindState: {
    open: false,
    query: '',
    caseSensitive: false,
    wholeWord: false,
    regex: false,
    matches: [],
    currentIndex: -1,
  },
  searchState: {
    query: '',
    caseSensitive: false,
    wholeWord: false,
    regex: false,
    include: '',
    exclude: '',
    detailsVisible: false,
    results: null,
    expanded: new Set(),
    running: false,
    token: 0,
  },
  searchDebounce: null,
  renderSigs: new Map(),
  APP_MENU_ITEMS: [],
  appMenu: element('div', 'app-menu hidden'),
  projectMenu: element('div', 'app-menu hidden'),
  isMobile: window.innerWidth <= 820,
  restoredSession: null,
};
