/** Shared UI state (SRP: data only, no rendering). All screens read and write through S; no other module owns mutable UI state. */
import { $, element, safeStorage } from './dom.js';

export function persistSession() {
  const payload = {
    taskId: S.selectedTaskId || '',
    tab: S.activeTab,
    drawer: !$('#drawer')?.classList.contains('hidden'),
    sidebarView: S.sidebarView,
    editorFiles: S.editorTabs.map((tab) => tab.path),
    activeFile: S.activeEditorPath,
  };
  safeStorage('set', S.SESSION_KEY, JSON.stringify(payload), 'session');
}

export function clearSession() { safeStorage('remove', S.SESSION_KEY, undefined, 'session'); }

// Only a browser reload keeps the session; a hard refresh or a fresh navigation starts clean.

export function readReloadSession() {
  let navType = 'navigate';
  try {
    const entries = typeof performance.getEntriesByType === 'function' ? performance.getEntriesByType('navigation') : [];
    if (entries && entries[0]) navType = entries[0].type;
    else if (performance.navigation) navType = performance.navigation.type === 1 ? 'reload' : 'navigate';
  } catch { /* older engines */ }
  const hardReload = safeStorage('get', S.RELOAD_INTENT_KEY, undefined, 'session') === 'hard';
  safeStorage('remove', S.RELOAD_INTENT_KEY, undefined, 'session');
  if (navType !== 'reload' || hardReload) { clearSession(); return null; }
  try {
    const parsed = JSON.parse(safeStorage('get', S.SESSION_KEY, undefined, 'session') || 'null');
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { return null; }
}

export const S = {
  AGENT_NAMES: { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini', opencode: 'OpenCode', cursor: 'Cursor', copilot: 'Copilot' },
  AGENT_SHORT: { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', opencode: 'OpenCode', cursor: 'Cursor', copilot: 'Copilot' },
  AGENT_ICONS: { claude: 'C', codex: 'CX', gemini: 'G', opencode: 'OC', cursor: 'CU', copilot: 'CP' },
  AGENT_BRAND: { claude: 'brand-anthropic', codex: 'brand-openai', gemini: 'brand-google', opencode: 'brand-opencode', cursor: 'brand-cursor', copilot: 'brand-github' },
  MODE_NAMES: { pipeline: 'Pipeline', chat: 'Chat', agent: 'Agente' },
  ACTIVE_STATUSES: ['queued', 'running', 'awaiting_approval', 'awaiting_input'],
  RESUMABLE_STATUSES: ['interrupted', 'failed', 'blocked'],
  state: null,
  selectedTaskId: '',
  selectedTask: null,
  sending: false,
  modelCatalogs: null,
  modelsLoading: false,
  composerMode: safeStorage('get', 'swe-mode') || 'chat',
  composerAgent: safeStorage('get', 'swe-agent') || '',
  connected: false,
  lastEventAt: 0,
  activeTab: 'metrics',
  searchTerm: '',
  knownAssets: null,
  assetNoticeShown: false,
  statusFilter: 'all',
  initialSelectionDone: false,
  composerModels: {},
  composerEfforts: {},
  accessToken: (() => {
  try {
    const url = new URL(window.location.href);
    const fromUrl = url.searchParams.get('token');
    if (fromUrl) {
      safeStorage('set', 'swe-token', fromUrl);
      url.searchParams.delete('token');
      window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
      return fromUrl;
    }
    return safeStorage('get', 'swe-token') || '';
  } catch { return ''; }
})(),
  picking: false,
  showHidden: false,
  rewindTarget: null,
  rewindStageTarget: null,
  editingMessageIndex: null,
  expandedStageOptions: new Set(),
  expandedStageSettings: new Set(),
  openDetails: new Set(),
  logBuffer: [],
  logsLoaded: false,
  taskChanges: { files: [], summary: null },
  changeTurns: {},
  changesLoaded: false,
  observabilityAutoFollow: false,
  observabilityActiveFilePath: null,
  taskTerminals: [],
  terminalsLoaded: false,
  userManuallyChangedTab: false,
  userManuallyChangedSidebarView: false,
  sidebarAutoSwitchKey: '',
  userManipulatedAccordion: false,
  userExpandedFilePaths: new Set(),
  autoExpandedPath: null,
  flowViewMode: 'diagram',
  editingProfileId: null,
  followObservability: true,
  SESSION_KEY: 'swe-session',
  RELOAD_INTENT_KEY: 'swe-reload-intent',
  openProjects: new Set(),
  historyGroupNodes: new Map(),
  historyItemNodes: new Map(),
  sidebarView: 'conversations',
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
  liveRefreshTimer: null,
  liveRefreshDirs: new Set(),
  liveRefreshRunning: false,
  gitRenderToken: 0,
  gitBranchesKey: null,
  gitGroupOpen: new Map(),
  gitRefreshTimer: null,
  contextMenuNode: null,
  editorTabs: [],
  activeEditorPath: null,
  editorView: false,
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
  gitState: null,
  gitGraphVisible: true,
  gitGraphRequest: 0,
  gitGraphLimit: 100,
  gitGraphExpanded: new Set(),
  gitGraphFileRequests: new Map(),
  searchState: {
  query: '',
  replacement: '',
  caseSensitive: false,
  wholeWord: false,
  regex: false,
  preserveCase: false,
  changedOnly: false,
  include: '',
  exclude: '',
  replaceVisible: false,
  detailsVisible: false,
  results: null,
  expanded: new Set(),
  running: false,
  token: 0,
},
  searchDebounce: null,
  messageNodes: new Map(),
  welcomeShown: false,
  welcomeLeaving: false,
  stickToBottom: true,
  renderQueued: false,
  FOLLOW_RESUME_MS: 5000,
  lastLiveRender: 0,
  foldManualUntil: new Map(),
  foldResumeTimers: new Map(),
  chatPinQueued: false,
  chatRailQueued: false,
  chatRailSig: '',
  chatRail: $('#chat-rail'),
  chatRailMenu: $('#chat-rail-menu'),
  chatRailHideTimer: null,
  renderSigs: new Map(),
  openArtifactFolds: new Set(),
  changesViewNodesByList: new Map(),
  obsTimelineNodes: new Map(),
  openTerminals: new Set(),
  openDiffCards: new Set(),
  openNestedDiffs: new Set(),
  conversationMetricsTaskId: null,
  globalMetricsLoadedAt: 0,
  globalMetricsSig: '',
  sidebarQueued: false,
  themeToggle: $('#theme-toggle'),
  activeArtifact: null,
  APP_MENU_ITEMS: undefined,
  appMenu: element('div', 'app-menu hidden'),
  projectMenu: element('div', 'app-menu hidden'),
  metricsQueued: false,
  stageDialog: null,
  brandHome: $('#brand-home'),
  chordCtrlK: false,
  chordTimeout: null,
  pollTimer: null,
  composerZone: document.querySelector('.composer-zone'),
  isMobile: window.innerWidth <= 820,
  restoredSession: undefined,
};
