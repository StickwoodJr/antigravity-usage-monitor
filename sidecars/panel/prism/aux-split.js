/* Licensed under GPL-3.0-only for antigravity-usage-monitor. */
// Obsidian Prism — Right Sidebar Standalone Two-Pane Multitasking (aux-split.js)
// Mounts a true standalone vertical secondary Antigravity SidePanel inside the right
// auxiliary pane using Antigravity's own React 18 tree + sidePanelV2 Redux store +
// isolated Router/Terminal/Workspace proxies, with GPU-composited spring drag-and-drop.

(function (root) {
  'use strict';

  const G = root || (typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : null);
  if (!G) return;

  try { G.__agPrismAuxSplit?.destroy?.(); } catch {}

  const STORAGE_KEY_V2 = 'ag-prism:aux-split.v2';
  const LEGACY_STORAGE_KEY_V1 = 'ag-prism:aux-split.v1';
  const MAX_STORED_CONVS = 200;

  const SASH_ID = 'ag-prism-aux-split-sash';
  const DROP_ID = 'ag-prism-aux-split-drop';
  const GHOST_ID = 'ag-prism-aux-split-ghost';
  const SHIELD_ID = 'ag-prism-aux-split-shield';
  const SPLIT_CTRL_KEY = '__ag_prism_aux_split_ctrl__';
  const BOTTOM_SCOPE_PREFIX = 'ag-aux-b::';
  const NEW_TAB_EMPTY_ID = 'newTab__empty';

  const SASH_HIT_H = 12;
  const MIN_PANE_PX = 128;
  const DEFAULT_RATIO = 0.5;
  const USAGE_MONITOR_SIDECAR_ID = 'usage-monitor/panel';
  const USAGE_MONITOR_LIVE_DEFAULT_PX = 684;
  const USAGE_MONITOR_LIVE_NARROW_PX = 720;
  const USAGE_MONITOR_MAX_FRAC = 0.72;
  const USAGE_MONITOR_SNAP_PX = 24;
  const PORTAL_OVERLAY_SEL = '[data-radix-popper-content-wrapper],[role="menu"],[role="listbox"],[role="dialog"],[data-slot*="popover"],[data-slot*="menu"],[data-ag-owned="1"]';
  const DRAG_THRESHOLD_PX = 6;
  const DETACH_VERTICAL_PX = 14;
  const MAGNETIC_DETENTS = [1 / 3, 0.5, 2 / 3];
  const MAGNETIC_SNAP_PX = 8;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const docOf = () => G.document || (typeof document !== 'undefined' ? document : null);
  const winOf = () => (G.window && typeof G.window === 'object' ? G.window : G);
  const locOf = () => G.location || (typeof location !== 'undefined' ? location : null);
  const lsOf = () => {
    try { return G.localStorage || (typeof localStorage !== 'undefined' ? localStorage : null); } catch { return null; }
  };
  const perfNow = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());
  const perfStart = () => {
    const probe = G.__agPerfProbe;
    return probe && typeof probe.recordSpan === 'function' ? perfNow() : -1;
  };
  const recordSpan = (name, startMs) => {
    if (startMs < 0) return;
    try {
      const probe = G.__agPerfProbe;
      if (probe && typeof probe.recordSpan === 'function') {
        probe.recordSpan(name, Math.max(0, perfNow() - startMs));
      }
    } catch {}
  };
  const getMotionEngine = () => {
    try { return G.__agMotionEngine || winOf()?.__agMotionEngine || null; } catch { return null; }
  };

  // ── Module Lifecycle State ────────────────────────────────────────────────
  let enabled = false;
  let destroyed = false;
  let listenersBound = false;
  let dragListenersBound = false;
  let suppressNextClick = false;
  let suppressClickTimer = 0;

  // Cached DOM & React Host Bridge
  let cachedFiberKey = '';
  let cachedAuxSplitEl = null;
  let cachedContainerEl = null;
  let cachedTopPaneEl = null;
  let cachedBottomPaneEl = null;
  let cachedTopStripEl = null;
  let cachedBottomStripEl = null;
  let auxSplitObserver = null;
  let bodyResizeObserver = null;
  let observedResizeEls = [];
  let retryMountTimer = 0;

  // Live React 18 / Redux / Router / TerminalStore bridge
  let hostBridge = null; // { gzeFiber, originalGze, reduxStore, routerCtx, realRouter, terminalCtx, realTerminalStore, workspaceScopeCtx, realWorkspaceScopeVal, reactElType, DMb, Hze }
  let activeController = null; // mounted AuxSplitController instance
  let reduxUnsub = null;
  let routerUnsub = null;
  let lastReduxSidePanelRef = null;
  let lastTopTabsRef = null;
  let lastBotTabsRef = null;
  let suppressReduxSyncDepth = 0;
  let lastConvKey = '';
  let currentPrimaryScope = null;
  let currentCascadeId = '';

  // Redux dispatch interception (routes Bottom Pane '+' / Open File / Plugins / Search opens to Bottom Pane)
  let reduxDispatchHookedStore = null;
  let origReduxDispatch = null;
  let hadOwnReduxDispatch = false;
  let origOwnReduxDispatch = null;
  let bypassDispatchRewrite = false;
  let lastGesturePane = 'top'; // 'top' | 'bottom' | 'other'
  let lastBottomGestureAt = 0;
  let lastKeyTarget = null;
  let lastKeyTargetPane = 'other';

  // Per-conversation, per-pane MRU tab history (bounded LRU so dragging active tab falls back to last visited tab)
  const mruByConv = new Map(); // convKey -> { top: string[], bottom: string[] }
  const bottomScopeCache = new Map(); // `${convKey}|${projectId}` -> stable panelScope object

  // Terminal store split filtering (zero PTY teardown on move/unsplit)
  let terminalStoreHooked = null;
  let origProcessesValues = null;
  let origCreateTerminal = null;
  let hadOwnCreateTerminal = false;
  let origOwnCreateTerminal = null;
  let bottomTerminalSet = new Set(); // terminalIds / groupKeys owned by bottom pane in current conv
  const bottomTerminalsByConv = new Map(); // convKey -> Set<string>
  const remappedTermEntries = typeof WeakMap === 'function' ? new WeakMap() : null;
  let cachedPane2TermProxy = null;
  let cachedPane2TermSource = null;
  let cachedPane2TermConvKey = '';
  let cachedPane2RouterProxy = null;
  let cachedPane2RouterSource = null;
  let cachedPane2RouterScopeKey = '';
  let cachedPane2WsProxy = null;
  let cachedPane2WsSource = null;
  let cachedPane2WsCascadeId = '';
  let cachedSashVNode = null;
  let cachedSashElType = null;

  // In-memory store cache (hostScope -> convKey -> { split, ratio, focusedPane, bottomTerminals, updatedAt })
  let storeCache = null;
  let storeCacheHost = '';
  let storeCacheSize = 0;
  let rootStoreCache = null;
  let persistBatchDepth = 0;
  let persistBatchDirty = false;
  let deferredPersistTimer = 0;

  // Live per-conversation active layout state
  let currentConvState = {
    convKey: 'home',
    split: false,
    ratio: DEFAULT_RATIO,
    hasCustomRatio: false,
    focusedPane: 'top', // 'top' | 'bottom'
  };

  // Owned UI DOM references (data-ag-owned="1")
  let shieldEl = null;
  let dropEl = null;
  let dropZoneEl = null;
  let dropBadgeEl = null;
  let dropIconEl = null;
  let dropTextEl = null;
  let ghostEl = null;

  // Frame-coalesced layout & animation state
  let layoutRafId = 0;
  let dragRafId = 0;
  let sashRafId = 0;
  let postCommitResizeTimer = 0;
  let activeSplitContainerEl = null;
  let topActionBtnHost = null;
  let bottomActionBtnHost = null;
  let lastSashRatio = -1;
  let lastAppliedTopFlexBasis = '';
  let lastAppliedTopPx = -1;
  let lastPartingKey = '';
  let lastDropGeomKey = '';
  let lastDropZoneAttr = '';
  let lastDropW = -1;
  let lastDropH = -1;
  let lastGhostTransform = '';

  // Finite-state drag machines
  // tabDrag.mode: 'pending' | 'reorder' | 'detach' | 'settling'
  let tabDrag = null;
  let sashDrag = null;

  // ── Pure Utilities ────────────────────────────────────────────────────────
  const clampRatio = (r, availH = 0) => {
    const num = Number(r);
    let val = Number.isFinite(num) ? num : DEFAULT_RATIO;
    const innerH = availH > SASH_HIT_H ? availH - SASH_HIT_H : 0;
    const minFrac = innerH > MIN_PANE_PX * 2 ? Math.max(0.18, MIN_PANE_PX / innerH) : 0.2;
    const maxFrac = 1 - minFrac;
    if (val < minFrac) val = minFrac;
    if (val > maxFrac) val = maxFrac;
    return Math.round(val * 1000) / 1000;
  };

  const applyMagneticDetent = (ratio, availH, bypass = false) => {
    const clamped = clampRatio(ratio, availH);
    if (bypass || availH <= SASH_HIT_H) return clamped;
    const innerH = availH - SASH_HIT_H;
    const snapFrac = MAGNETIC_SNAP_PX / Math.max(1, innerH);
    for (let i = 0; i < MAGNETIC_DETENTS.length; i += 1) {
      const target = MAGNETIC_DETENTS[i];
      if (Math.abs(clamped - target) <= snapFrac) {
        return clampRatio(target, availH);
      }
    }
    return clamped;
  };

  const parseSidecarTabId = (tabId) => {
    const id = String(tabId || '');
    if (!id.startsWith('sidecar__')) return null;
    const rest = id.slice('sidecar__'.length);
    const sep = rest.indexOf('__');
    if (sep < 0) return { sidecarId: rest, path: '/' };
    return { sidecarId: rest.slice(0, sep), path: rest.slice(sep + 2) || '/' };
  };

  const normalizeSidecarUrl = (rawUrl, sidecarIdHint = '') => {
    const src = String(rawUrl || '').trim();
    if (!src) return { sidecarId: String(sidecarIdHint || ''), path: '/' };
    try {
      const u = new URL(src, 'http://127.0.0.1');
      let pathname = String(u.pathname || '/');
      let sidecarId = String(sidecarIdHint || '');
      if (u.protocol === 'plugin:') {
        // plugin://<plugin-id>/<sidecar-name>/<route...> -> normalize path by stripping leading /<sidecar-name>
        const segs = pathname.split('/').filter(Boolean);
        if (!sidecarId && u.hostname) {
          sidecarId = segs.length > 0 ? `${u.hostname}/${segs[0]}` : u.hostname;
        }
        if (sidecarId && sidecarId.includes('/')) {
          const prefix = '/' + sidecarId.split('/').slice(1).join('/');
          if (pathname === prefix || pathname.startsWith(prefix + '/')) {
            pathname = pathname.slice(prefix.length) || '/';
          }
        } else if (segs.length >= 1) {
          pathname = '/' + segs.slice(1).join('/');
        }
      }
      const normPath = pathname.replace(/\/+$/, '') || '/';
      return { sidecarId, path: normPath };
    } catch {
      return { sidecarId: String(sidecarIdHint || ''), path: '/' };
    }
  };

  const buildConvKey = (scope) => {
    if (!scope || typeof scope !== 'object') {
      const loc = locOf();
      const m = String(loc?.pathname || '').match(/\/c\/([0-9a-f-]{8,})/i);
      if (m && m[1]) return `cascadeId:${m[1]}`;
      return 'home';
    }
    if (scope.kind === 'cascadeId' && scope.cascadeId) return `cascadeId:${scope.cascadeId}`;
    if (scope.kind === 'draft') return `draft:${scope.projectId || scope.cascadeId || 'default'}`;
    if (scope.kind === 'customView' && scope.viewId) return `customView:${scope.viewId}`;
    return 'home';
  };

  const buildBottomScope = (convKey, primaryScope) => {
    const ck = convKey || 'home';
    const pid = primaryScope?.projectId || '';
    const cacheKey = pid ? `${ck}|${pid}` : ck;
    let hit = bottomScopeCache.get(cacheKey);
    if (!hit) {
      hit = {
        kind: 'draft',
        cascadeId: `${BOTTOM_SCOPE_PREFIX}${ck}`,
        ...(pid ? { projectId: pid } : {}),
      };
      if (bottomScopeCache.size >= 64) {
        const oldest = bottomScopeCache.keys().next().value;
        if (oldest !== undefined) bottomScopeCache.delete(oldest);
      }
      bottomScopeCache.set(cacheKey, hit);
    }
    return hit;
  };

  const getHostScopeKey = () => {
    const loc = locOf();
    const h = String(loc?.host || loc?.origin || '').trim();
    return h || 'default';
  };

  const isMapLike = (m) => Boolean(m && typeof m === 'object' && typeof m.values === 'function' && typeof m.get === 'function');

  const isTerminalTabId = (tabId) => String(tabId || '').startsWith('terminal__');
  const getTerminalKeyFromTabId = (tabId) => {
    const s = String(tabId || '');
    return s.startsWith('terminal__') ? s.slice('terminal__'.length) : '';
  };

  const isSidecarTabId = (tabId) => String(tabId || '').startsWith('sidecar__');

  const isUsageMonitorTabId = (tabId) => {
    const parsed = parseSidecarTabId(tabId);
    if (!parsed) return false;
    return parsed.sidecarId === USAGE_MONITOR_SIDECAR_ID || parsed.sidecarId.startsWith(`${USAGE_MONITOR_SIDECAR_ID}/`);
  };

  const isSamePanelScope = (a, b) => {
    if (!a || !b || a.kind !== b.kind) return false;
    if (a.kind === 'customView') return a.viewId === b.viewId;
    return a.cascadeId === b.cascadeId;
  };

  const measureUsageMonitorLiveHeightPx = (availW, panePos) => {
    const stripH = panePos === 'bottom' ? 36 : 40;
    try {
      const D = docOf();
      const slot = D?.querySelector?.(`[data-testid="sidecar-iframe-slot"][data-sidecar-id="${USAGE_MONITOR_SIDECAR_ID}"]`);
      const iframe = slot?.querySelector?.('iframe');
      const doc = iframe?.contentDocument;
      if (doc?.body) {
        // Measure the actual Live Overview content host (NOT the 100vh #app/body shell!)
        const host = doc.querySelector?.('[data-view-pane="overview"] .overview-modules-host, .overview-modules-host, [data-view-pane="overview"]');
        if (host && typeof host.getBoundingClientRect === 'function') {
          const scrollTop = Number(doc.scrollingElement?.scrollTop || doc.documentElement?.scrollTop || 0);
          const bottom = Math.round(host.getBoundingClientRect().bottom + scrollTop);
          if (bottom >= 300 && bottom <= 900) {
            return bottom + stripH + 8;
          }
        }
      }
    } catch {}
    return availW > 0 && availW <= 390 ? USAGE_MONITOR_LIVE_NARROW_PX : USAGE_MONITOR_LIVE_DEFAULT_PX;
  };

  const computeUsageMonitorLiveRatio = (availH = 0, availW = 0, panePos = 'top') => {
    const h = Number(availH) || 0;
    const w = Number(availW) || 0;
    let paneFrac = 2 / 3;
    if (h > SASH_HIT_H + MIN_PANE_PX) {
      const idealPx = measureUsageMonitorLiveHeightPx(w, panePos);
      const maxAllowed = Math.min(USAGE_MONITOR_MAX_FRAC, 1 - MIN_PANE_PX / Math.max(1, h - SASH_HIT_H));
      paneFrac = Math.max(DEFAULT_RATIO, Math.min(maxAllowed, idealPx / h));
      // Snap cleanly onto the 2/3 magnetic detent when right beneath the end of Usage Monitor
      if (Math.abs(paneFrac - 2 / 3) * h <= USAGE_MONITOR_SNAP_PX) {
        paneFrac = 2 / 3;
      }
    }
    const topRatio = panePos === 'bottom' ? 1 - paneFrac : paneFrac;
    return clampRatio(topRatio, h);
  };

  const getPaneSlice = (sidePanelV2, scope) => {
    if (!sidePanelV2 || !scope) return null;
    if (scope.kind === 'cascadeId' || scope.kind === 'draft') {
      return sidePanelV2.conversationPanes?.[scope.cascadeId] || null;
    }
    if (scope.kind === 'customView') {
      return sidePanelV2.customViewPanes?.[scope.viewId] || null;
    }
    return null;
  };

  // ── Per-Conversation Persistence (v2, LRU-capped, zero re-parse, coalesced) ──
  const loadHostStoreMap = () => {
    const hostKey = getHostScopeKey();
    if (storeCache && storeCacheHost === hostKey) return storeCache;
    storeCacheHost = hostKey;
    storeCache = Object.create(null);
    storeCacheSize = 0;
    rootStoreCache = { version: 2, scopes: {} };
    const ls = lsOf();
    if (!ls || typeof ls.getItem !== 'function') return storeCache;
    try {
      // Clean up legacy v1 storage once migrated
      try { if (ls.getItem(LEGACY_STORAGE_KEY_V1)) ls.removeItem?.(LEGACY_STORAGE_KEY_V1); } catch {}
      const raw = ls.getItem(STORAGE_KEY_V2);
      if (!raw) return storeCache;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.scopes && typeof parsed.scopes === 'object') {
        rootStoreCache = parsed;
      }
      const hostEntries = parsed?.scopes?.[hostKey];
      if (hostEntries && typeof hostEntries === 'object' && !Array.isArray(hostEntries)) {
        for (const [k, v] of Object.entries(hostEntries)) {
          if (!v || typeof v !== 'object') continue;
          storeCache[k] = {
            split: v.split === true,
            ratio: clampRatio(v.ratio),
            hasCustomRatio: v.hasCustomRatio === true,
            focusedPane: v.focusedPane === 'bottom' ? 'bottom' : 'top',
            bottomTerminals: Array.isArray(v.bottomTerminals) ? v.bottomTerminals.map(String).filter(Boolean).slice(0, 32) : [],
            updatedAt: Number(v.updatedAt) || Date.now(),
          };
          storeCacheSize += 1;
        }
      }
    } catch {}
    return storeCache;
  };

  const persistHostStoreMap = () => {
    if (deferredPersistTimer) {
      try { clearTimeout(deferredPersistTimer); } catch {}
      deferredPersistTimer = 0;
    }
    const ls = lsOf();
    if (!ls || typeof ls.setItem !== 'function') return;
    const hostKey = getHostScopeKey();
    const map = loadHostStoreMap();
    // LRU prune ONLY when exceeding MAX_STORED_CONVS (O(1) skip in common case)
    if (storeCacheSize > MAX_STORED_CONVS) {
      const entries = Object.entries(map);
      if (entries.length > MAX_STORED_CONVS) {
        entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
        const trimmed = Object.create(null);
        for (let i = 0; i < MAX_STORED_CONVS; i += 1) {
          trimmed[entries[i][0]] = entries[i][1];
        }
        storeCache = trimmed;
        storeCacheSize = MAX_STORED_CONVS;
      } else {
        storeCacheSize = entries.length;
      }
    }
    try {
      if (!rootStoreCache || typeof rootStoreCache !== 'object' || !rootStoreCache.scopes) {
        rootStoreCache = { version: 2, scopes: {} };
      }
      rootStoreCache.version = 2;
      rootStoreCache.scopes[hostKey] = storeCache;
      ls.setItem(STORAGE_KEY_V2, JSON.stringify(rootStoreCache));
    } catch {}
  };

  const flushDeferredPersist = () => {
    if (deferredPersistTimer) {
      try { clearTimeout(deferredPersistTimer); } catch {}
      deferredPersistTimer = 0;
      persistHostStoreMap();
    }
  };

  const getConvTerminalSet = (convKey) => {
    let set = bottomTerminalsByConv.get(convKey);
    if (!set) {
      const saved = loadHostStoreMap()[convKey];
      set = new Set(Array.isArray(saved?.bottomTerminals) ? saved.bottomTerminals : []);
      if (bottomTerminalsByConv.size >= MAX_STORED_CONVS) {
        const oldest = bottomTerminalsByConv.keys().next().value;
        if (oldest !== undefined && oldest !== currentConvState.convKey) bottomTerminalsByConv.delete(oldest);
      }
      bottomTerminalsByConv.set(convKey, set);
    }
    return set;
  };

  const saveCurrentConvState = (deferred = false) => {
    const convKey = currentConvState.convKey || 'home';
    const map = loadHostStoreMap();
    const tSet = getConvTerminalSet(convKey);
    if (!(convKey in map)) storeCacheSize += 1;
    map[convKey] = {
      split: Boolean(currentConvState.split),
      ratio: clampRatio(currentConvState.ratio),
      hasCustomRatio: Boolean(currentConvState.hasCustomRatio),
      focusedPane: currentConvState.focusedPane === 'bottom' ? 'bottom' : 'top',
      bottomTerminals: tSet.size > 0 ? Array.from(tSet).slice(0, 32) : [],
      updatedAt: Date.now(),
    };
    if (persistBatchDepth > 0) {
      persistBatchDirty = true;
      return;
    }
    if (deferred) {
      if (!deferredPersistTimer) {
        deferredPersistTimer = setTimeout(() => {
          deferredPersistTimer = 0;
          persistHostStoreMap();
        }, 250);
      }
      return;
    }
    persistHostStoreMap();
  };

  const batchOps = (fn) => {
    suppressReduxSyncDepth += 1;
    persistBatchDepth += 1;
    try {
      return fn();
    } finally {
      suppressReduxSyncDepth -= 1;
      persistBatchDepth -= 1;
      if (persistBatchDepth === 0 && persistBatchDirty) {
        persistBatchDirty = false;
        persistHostStoreMap();
      }
      if (suppressReduxSyncDepth === 0 && hostBridge?.reduxStore) {
        const sp = hostBridge.reduxStore.getState?.()?.sidePanelV2;
        if (sp) {
          lastReduxSidePanelRef = sp;
          if (currentPrimaryScope) {
            lastTopTabsRef = getPaneSlice(sp, currentPrimaryScope)?.tabs || null;
            lastBotTabsRef = currentConvState.split
              ? getPaneSlice(sp, buildBottomScope(currentConvState.convKey, currentPrimaryScope))?.tabs || null
              : null;
          }
        }
      }
    }
  };

  const activateConvState = (convKey) => {
    const key = convKey || 'home';
    const map = loadHostStoreMap();
    const rec = map[key];
    bottomTerminalSet = getConvTerminalSet(key);
    currentConvState = {
      convKey: key,
      split: Boolean(rec?.split),
      ratio: clampRatio(rec?.ratio ?? DEFAULT_RATIO),
      hasCustomRatio: Boolean(rec?.hasCustomRatio),
      focusedPane: rec?.focusedPane === 'bottom' ? 'bottom' : 'top',
    };
    lastTopTabsRef = null;
    lastBotTabsRef = null;
    return currentConvState;
  };

  // ── Per-Pane MRU Tab History & Internal Dispatch Helper ───────────────────
  const getConvMru = (convKey = currentConvState.convKey || 'home') => {
    let entry = mruByConv.get(convKey);
    if (!entry) {
      entry = { top: [], bottom: [] };
      if (mruByConv.size >= MAX_STORED_CONVS) {
        const oldest = mruByConv.keys().next().value;
        if (oldest !== undefined && oldest !== currentConvState.convKey) mruByConv.delete(oldest);
      }
      mruByConv.set(convKey, entry);
    }
    return entry;
  };

  const recordTabVisit = (paneId, tabId) => {
    const id = String(tabId || '').trim();
    if (!id || id === NEW_TAB_EMPTY_ID) return;
    const key = paneId === 'bottom' ? 'bottom' : 'top';
    const list = getConvMru()[key];
    const idx = list.indexOf(id);
    if (idx === 0) return;
    if (idx > 0) list.splice(idx, 1);
    list.unshift(id);
    if (list.length > 32) list.length = 32;
  };

  const dispatchInternal = (action) => {
    const store = hostBridge?.reduxStore;
    if (!store || typeof store.dispatch !== 'function') return undefined;
    const prev = bypassDispatchRewrite;
    bypassDispatchRewrite = true;
    try {
      return store.dispatch(action);
    } finally {
      bypassDispatchRewrite = prev;
    }
  };

  // ── DOM / Style Helpers ───────────────────────────────────────────────────
  const setAttrIfChanged = (el, name, val) => {
    if (!el) return false;
    if (val === null || val === undefined || val === '') {
      if (el.hasAttribute?.(name)) {
        el.removeAttribute(name);
        return true;
      }
      return false;
    }
    const s = String(val);
    if (el.getAttribute?.(name) !== s) {
      el.setAttribute(name, s);
      return true;
    }
    return false;
  };

  const setHtmlAttr = (name, val) => {
    const html = docOf()?.documentElement;
    if (!html) return;
    setAttrIfChanged(html, name, val);
  };

  const isOwnNode = (el) => {
    if (!el) return false;
    if (el === shieldEl || el === dropEl || el === ghostEl) return true;
    if (topActionBtnHost && (el === topActionBtnHost || topActionBtnHost.contains?.(el))) return true;
    if (bottomActionBtnHost && (el === bottomActionBtnHost || bottomActionBtnHost.contains?.(el))) return true;
    if (el.getAttribute?.('data-ag-owned') === '1') return true;
    const p = el.parentElement;
    if (p && p.getAttribute?.('data-ag-owned') === '1') return true;
    const gp = p?.parentElement;
    if (gp && gp.getAttribute?.('data-ag-owned') === '1') return true;
    return false;
  };

  const getMotionTier = () => {
    const me = getMotionEngine();
    if (me && typeof me.getMotionTier === 'function') {
      try { return me.getMotionTier(); } catch {}
    }
    const html = docOf()?.documentElement;
    const raw = html?.getAttribute?.('data-ag-cs-motion') || 'standard';
    return raw;
  };

  const isMotionOff = () => getMotionTier() === 'off';

  const makeSvgIcon = (kind, size = 13) => {
    const D = docOf();
    if (!D || typeof D.createElementNS !== 'function') return null;
    const svg = D.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.5');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const add = (tag, attrs) => {
      const n = D.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
      svg.appendChild(n);
    };
    if (kind === 'split') {
      add('rect', { x: 2.25, y: 2.25, width: 11.5, height: 11.5, rx: 2 });
      add('line', { x1: 2.5, y1: 8, x2: 13.5, y2: 8 });
    } else if (kind === 'swap') {
      add('path', { d: 'M5 3v10' });
      add('path', { d: 'M2.75 5.25 5 3l2.25 2.25' });
      add('path', { d: 'M11 13V3' });
      add('path', { d: 'M8.75 10.75 11 13l2.25-2.25' });
    } else if (kind === 'close') {
      add('path', { d: 'M4.25 4.25 11.75 11.75' });
      add('path', { d: 'M11.75 4.25 4.25 11.75' });
    } else if (kind === 'dock-top') {
      add('rect', { x: 2.25, y: 2.25, width: 11.5, height: 11.5, rx: 2 });
      add('rect', { x: 3.75, y: 3.75, width: 8.5, height: 3.5, rx: 1, fill: 'currentColor', stroke: 'none', opacity: '0.85' });
    } else if (kind === 'dock-bottom') {
      add('rect', { x: 2.25, y: 2.25, width: 11.5, height: 11.5, rx: 2 });
      add('rect', { x: 3.75, y: 8.75, width: 8.5, height: 3.5, rx: 1, fill: 'currentColor', stroke: 'none', opacity: '0.85' });
    } else if (kind === 'dock-strip') {
      add('rect', { x: 2.25, y: 2.25, width: 11.5, height: 11.5, rx: 2 });
      add('line', { x1: 5.5, y1: 5.5, x2: 10.5, y2: 5.5 });
      add('path', { d: 'M8 8v3.5' });
      add('path', { d: 'M6.25 9.75 8 8l1.75 1.75' });
    }
    return svg;
  };

  // ── Structural Fiber Discovery (Zero Minified Name Assumptions) ───────────
  const getFiber = (el) => {
    if (!el || typeof el !== 'object') return null;
    try {
      if (cachedFiberKey) {
        const hit = el[cachedFiberKey];
        if (hit) return hit;
      }
      const keys = Object.keys(el);
      for (let i = 0; i < keys.length; i += 1) {
        const k = keys[i];
        if (k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')) {
          cachedFiberKey = k;
          return el[k];
        }
      }
    } catch {}
    return null;
  };

  const getAuxPaneRoot = () => {
    if (cachedAuxSplitEl && cachedAuxSplitEl.isConnected !== false) {
      const auxPane = cachedAuxSplitEl.lastElementChild || cachedAuxSplitEl.children?.[cachedAuxSplitEl.children.length - 1] || null;
      if (auxPane && auxPane !== cachedAuxSplitEl.firstElementChild) {
        return { split: cachedAuxSplitEl, auxPane };
      }
    }
    const D = docOf();
    if (!D || typeof D.querySelector !== 'function') return null;
    const split = D.querySelector('[data-testid="aux-pane-split"]');
    if (!split) return null;
    cachedAuxSplitEl = split;
    const auxPane = split.lastElementChild || split.children?.[split.children.length - 1] || null;
    if (!auxPane || auxPane === split.firstElementChild) return null;
    return { split, auxPane };
  };

  const getAuxContainerEl = () => {
    const roots = getAuxPaneRoot();
    if (!roots) {
      cachedContainerEl = null;
      return null;
    }
    if (cachedContainerEl && cachedContainerEl.isConnected !== false && roots.auxPane.contains?.(cachedContainerEl)) {
      return { ...roots, container: cachedContainerEl };
    }
    const openEl = roots.auxPane.querySelector?.('[data-aux-pane-open]') || null;
    if (openEl) {
      cachedContainerEl = openEl;
      return { ...roots, container: openEl };
    }
    // Fallback for test mocks without data-aux-pane-open wrapper
    const scroller = roots.auxPane.querySelector?.('[data-testid="side-panel-tab-strip-scroller"]');
    const shell = scroller?.parentElement?.parentElement || null;
    const container = shell ? shell.parentElement || roots.auxPane : null;
    if (container) cachedContainerEl = container;
    return container ? { ...roots, container } : null;
  };

  const resolvePaneElements = (container) => {
    if (!container) {
      cachedTopPaneEl = null;
      cachedBottomPaneEl = null;
      return { topPane: null, bottomPane: null };
    }
    const topPane = container.firstElementChild || null;
    let bottomPane = cachedBottomPaneEl;
    if (!bottomPane || bottomPane.parentNode !== container || bottomPane.getAttribute?.('data-ag-ss-pane') !== 'bottom') {
      bottomPane = null;
      const kids = container.children || [];
      for (let i = kids.length - 1; i >= 1; i -= 1) {
        if (kids[i]?.getAttribute?.('data-ag-ss-pane') === 'bottom') {
          bottomPane = kids[i];
          break;
        }
      }
      if (!bottomPane && container.querySelector) {
        bottomPane = container.querySelector('[data-ag-ss-pane="bottom"]') || null;
      }
    }
    cachedTopPaneEl = topPane;
    cachedBottomPaneEl = bottomPane;
    return { topPane, bottomPane };
  };

  const discoverHostBridge = () => {
    if (hostBridge && hostBridge.gzeFiber && hostBridge.reduxStore) {
      // O(1) verification using cachedContainerEl
      const openEl = cachedContainerEl && cachedContainerEl.isConnected !== false
        ? cachedContainerEl
        : getAuxContainerEl()?.container;
      const curF = openEl ? getFiber(openEl) : null;
      if (curF && (curF.return === hostBridge.gzeFiber || curF.return === hostBridge.gzeFiber.alternate)) {
        return hostBridge;
      }
    }
    const t0 = perfStart();
    const ctx = getAuxContainerEl();
    if (!ctx?.container) return null;
    const divFiber = getFiber(ctx.container);
    if (!divFiber) return null;

    // Immediate parent function component rendering div[data-aux-pane-open] is Gze
    let gzeFiber = divFiber.return;
    while (gzeFiber && gzeFiber.tag !== 0) gzeFiber = gzeFiber.return;
    if (!gzeFiber || typeof gzeFiber.type !== 'function') return null;

    let reduxStore = null;
    let reduxSubscription = null;
    let routerCtx = null;
    let realRouter = null;
    let terminalCtx = null;
    let realTerminalStore = null;
    let workspaceScopeCtx = null;
    let realWorkspaceScopeVal = null;

    for (let f = gzeFiber.return, depth = 0; f && depth < 1000; f = f.return, depth += 1) {
      const mp = f.memoizedProps;
      if (!mp || typeof mp !== 'object') continue;
      if (!reduxStore && mp.store && typeof mp.store.getState === 'function' && typeof mp.store.dispatch === 'function') {
        reduxStore = mp.store;
      }
      if (f.tag === 10 && mp.value !== undefined) {
        const val = mp.value;
        const ctxObj = f.type?._context || f.type;
        if (val?.store && typeof val.store.getState === 'function' && typeof val.store.dispatch === 'function') {
          if (!reduxStore) reduxStore = val.store;
          if (!reduxSubscription && val.subscription && typeof val.subscription.notifyNestedSubs === 'function') {
            reduxSubscription = val.subscription;
          }
        }
        if (!realRouter && val && typeof val === 'object' && typeof val.navigate === 'function' && typeof val.parseLocation === 'function' && val.__store) {
          realRouter = val;
          routerCtx = ctxObj;
        }
        if (!realTerminalStore && val && typeof val === 'object' && isMapLike(val.processesById) && typeof val.createTerminal === 'function') {
          realTerminalStore = val;
          terminalCtx = ctxObj;
        }
        if (!realWorkspaceScopeVal && val && typeof val === 'object' && val.surface === 'auxPane' && typeof val.useWorkspaceScope === 'function') {
          realWorkspaceScopeVal = val;
          workspaceScopeCtx = ctxObj;
        }
        if (reduxStore && reduxSubscription && realRouter && realTerminalStore && realWorkspaceScopeVal) {
          break;
        }
      }
    }

    if (!reduxStore) return null;

    // Also inspect divFiber's existing child (DMb -> Hze) so we know them even before first rerender
    let DMb = null;
    let Hze = null;
    let reactElType = Symbol.for('react.element');
    try {
      const ch = divFiber.memoizedProps?.children;
      const firstEl = Array.isArray(ch) ? ch[0] : ch;
      if (firstEl && typeof firstEl === 'object' && firstEl.$$typeof) {
        reactElType = firstEl.$$typeof;
        DMb = firstEl.type || null;
        const inner = firstEl.props?.children;
        if (inner && typeof inner === 'object' && typeof inner.type === 'function') {
          Hze = inner.type;
          if (inner.props?.panelScope) currentPrimaryScope = inner.props.panelScope;
        }
        if (typeof firstEl.props?.value === 'string') currentCascadeId = firstEl.props.value;
      }
    } catch {}

    hostBridge = {
      gzeFiber,
      originalGze: gzeFiber.elementType || gzeFiber.type,
      reduxStore,
      reduxSubscription,
      routerCtx,
      realRouter,
      terminalCtx,
      realTerminalStore,
      workspaceScopeCtx,
      realWorkspaceScopeVal,
      reactElType,
      DMb,
      Hze,
    };
    recordSpan('auxSplit.discover', t0);
    return hostBridge;
  };

  // ── Pure React Element Constructor (Zero React Import Required) ───────────
  const createEl = (type, props, ...children) => {
    const $$typeof = hostBridge?.reactElType || Symbol.for('react.element');
    let key = null;
    let ref = null;
    const outProps = {};
    if (props && typeof props === 'object') {
      for (const k of Object.keys(props)) {
        if (k === 'key') key = props.key == null ? null : String(props.key);
        else if (k === 'ref') ref = props.ref;
        else outProps[k] = props[k];
      }
    }
    if (children.length === 1) outProps.children = children[0];
    else if (children.length > 1) outProps.children = children;
    return { $$typeof, type, key, ref, props: outProps, _owner: null };
  };

  // ── Isolated Terminal Store Proxy & Non-Destructive Pane 1 Filter ─────────
  const resolveTerminalGroupKey = (termStore, proc) => {
    if (!proc) return '';
    try {
      if (typeof termStore?.getTerminalGroupKey === 'function' && proc.terminalId) {
        const key = termStore.getTerminalGroupKey(proc.terminalId);
        if (key) return String(key);
      }
    } catch {}
    try {
      const gMap = termStore?.splitGroupProvider?.getState?.();
      const grouped = gMap?.get?.(proc.terminalId);
      if (grouped) return String(grouped);
    } catch {}
    return String(proc.splitGroupId || proc.terminalId || '');
  };

  const isTerminalAssignedToBottom = (termStore, proc) => {
    if (!proc || !currentConvState.split || bottomTerminalSet.size === 0) return false;
    const tid = String(proc.terminalId || '');
    const gKey = resolveTerminalGroupKey(termStore, proc);
    return bottomTerminalSet.has(tid) || (gKey && bottomTerminalSet.has(gKey));
  };

  const fireTerminalListsChanged = (termStore) => {
    if (!termStore?.listsChanged?.fire) return;
    try {
      const keys = new Set();
      if (isMapLike(termStore.processesById)) {
        const iter = origProcessesValues ? origProcessesValues() : termStore.processesById.values();
        for (const entry of iter) {
          if (entry?.listKey) keys.add(entry.listKey);
        }
      }
      if (currentCascadeId) keys.add(`conv:${currentCascadeId}`);
      keys.add('conv:');
      if (keys.size > 0) termStore.listsChanged.fire(keys);
    } catch {}
  };

  const assignCreatedTerminalToBottom = (termStore, proc, topPrevActive) => {
    if (!proc || !proc.terminalId) return;
    const gKey = resolveTerminalGroupKey(termStore, proc);
    bottomTerminalSet.add(String(proc.terminalId));
    if (gKey) bottomTerminalSet.add(gKey);
    saveCurrentConvState();
    fireTerminalListsChanged(termStore);
    if (hostBridge?.reduxStore && currentPrimaryScope) {
      const bScope = buildBottomScope(currentConvState.convKey, currentPrimaryScope);
      const tabId = `terminal__${gKey || proc.terminalId}`;
      recordTabVisit('bottom', tabId);
      dispatchInternal({
        type: 'sidePanelV2/setActiveTab',
        payload: { panelScope: bScope, tabId },
      });
      // Global New Terminal command handler may also switch Top Pane onto the newly
      // created terminal; restore Top Pane's previous active tab if it was hijacked.
      if (topPrevActive && topPrevActive !== tabId) {
        const restoreTop = () => {
          if (destroyed || !enabled || !currentConvState.split || !hostBridge?.reduxStore || !currentPrimaryScope) return;
          const stNow = hostBridge.reduxStore.getState?.()?.sidePanelV2;
          const topSlice = getPaneSlice(stNow, currentPrimaryScope);
          const urlTab = hostBridge.realRouter?.state?.location?.search?.tab;
          if (topSlice?.activeTabId === tabId || urlTab === tabId) {
            setActiveTabInPane('top', topPrevActive);
          }
        };
        restoreTop();
        setTimeout(restoreTop, 0);
      }
    }
  };

  const iterAllTerminals = (termStore) => (
    origProcessesValues ? origProcessesValues() : termStore.processesById.values()
  );

  const getRemappedBottomEntry = (entry) => {
    if (!entry || typeof entry.listKey !== 'string' || !entry.listKey.startsWith('conv:')) return entry;
    if (entry.listKey === 'conv:') return entry;
    if (remappedTermEntries) {
      let mapped = remappedTermEntries.get(entry);
      if (!mapped || mapped.proc !== entry.proc) {
        mapped = { ...entry, listKey: 'conv:' };
        remappedTermEntries.set(entry, mapped);
      }
      return mapped;
    }
    return { ...entry, listKey: 'conv:' };
  };

  const ensureTerminalStoreHooked = (termStore) => {
    if (!termStore?.processesById || terminalStoreHooked === termStore) return;
    unhookTerminalStore();
    const map = termStore.processesById;
    const origValues = typeof map.values === 'function' ? map.values.bind(map) : null;
    if (!origValues) return;
    terminalStoreHooked = termStore;
    origProcessesValues = origValues;
    map.values = function filteredTopTerminalValues() {
      if (destroyed || !enabled || !currentConvState.split || bottomTerminalSet.size === 0) {
        return origValues();
      }
      return (function* () {
        for (const entry of origValues()) {
          if (!isTerminalAssignedToBottom(termStore, entry?.proc)) yield entry;
        }
      })();
    };
    if (typeof termStore.createTerminal === 'function') {
      hadOwnCreateTerminal = Object.prototype.hasOwnProperty.call(termStore, 'createTerminal');
      origOwnCreateTerminal = hadOwnCreateTerminal ? termStore.createTerminal : null;
      const boundCreate = termStore.createTerminal.bind(termStore);
      origCreateTerminal = boundCreate;
      termStore.createTerminal = async function hookedCreateTerminal(opts, ...rest) {
        const splitFromId = opts && typeof opts === 'object' ? opts.splitFromTerminalId : '';
        const splitFromBottom = splitFromId
          ? isTerminalAssignedToBottom(termStore, termStore.processesById.get(splitFromId)?.proc)
          : false;
        const routeToBottom = !destroyed && enabled && currentConvState.split && (
          splitFromBottom || (!splitFromId && currentConvState.focusedPane === 'bottom')
        );
        const topPrevActive = routeToBottom ? getActiveTabIdInPane('top') : null;
        const proc = await boundCreate(opts, ...rest);
        if (routeToBottom && proc && proc.terminalId) {
          assignCreatedTerminalToBottom(termStore, proc, topPrevActive);
        }
        return proc;
      };
    }
  };

  const unhookTerminalStore = () => {
    if (!terminalStoreHooked) return;
    const store = terminalStoreHooked;
    try {
      if (origProcessesValues && store.processesById) {
        store.processesById.values = origProcessesValues;
      }
      if (origCreateTerminal) {
        if (hadOwnCreateTerminal) store.createTerminal = origOwnCreateTerminal;
        else delete store.createTerminal;
      }
    } catch {}
    terminalStoreHooked = null;
    origProcessesValues = null;
    origCreateTerminal = null;
    hadOwnCreateTerminal = false;
    origOwnCreateTerminal = null;
    cachedPane2TermProxy = null;
    cachedPane2TermSource = null;
    cachedPane2TermConvKey = '';
    fireTerminalListsChanged(store);
  };

  const getPane2TerminalStoreProxy = (realStore, convKey) => {
    if (!realStore) return null;
    if (cachedPane2TermProxy && cachedPane2TermSource === realStore && cachedPane2TermConvKey === convKey) {
      return cachedPane2TermProxy;
    }
    ensureTerminalStoreHooked(realStore);

    const mapBound = new Map();
    const bottomValuesFn = () => (function* () {
      const iter = origProcessesValues ? origProcessesValues() : Map.prototype.values.call(realStore.processesById);
      for (const entry of iter) {
        if (isTerminalAssignedToBottom(realStore, entry?.proc)) {
          yield getRemappedBottomEntry(entry);
        }
      }
    })();

    const filteredMap = new Proxy(realStore.processesById, {
      get(target, prop) {
        if (prop === 'values') return bottomValuesFn;
        const v = Reflect.get(target, prop, target);
        if (typeof v !== 'function') return v;
        let bound = mapBound.get(prop);
        if (!bound || bound.__orig !== v) {
          bound = v.bind(target);
          bound.__orig = v;
          mapBound.set(prop, bound);
        }
        return bound;
      },
    });

    const storeBound = new Map();
    const createBottomTerminalFn = async function createBottomTerminal(opts, ...rest) {
      const patchedOpts = opts && typeof opts === 'object'
        ? { ...opts, conversationId: opts.conversationId || currentCascadeId || undefined }
        : opts;
      const topPrevActive = getActiveTabIdInPane('top');
      const fn = origCreateTerminal || realStore.createTerminal.bind(realStore);
      const proc = await fn(patchedOpts, ...rest);
      if (proc && proc.terminalId) {
        assignCreatedTerminalToBottom(realStore, proc, topPrevActive);
      }
      return proc;
    };

    cachedPane2TermSource = realStore;
    cachedPane2TermConvKey = convKey;
    cachedPane2TermProxy = new Proxy(realStore, {
      get(target, prop) {
        if (prop === 'processesById') return filteredMap;
        if (prop === 'createTerminal') return createBottomTerminalFn;
        const v = Reflect.get(target, prop, target);
        if (typeof v !== 'function') return v;
        let bound = storeBound.get(prop);
        if (!bound || bound.__orig !== v) {
          bound = v.bind(target);
          bound.__orig = v;
          storeBound.set(prop, bound);
        }
        return bound;
      },
    });
    return cachedPane2TermProxy;
  };

  // ── Isolated TanStack Router Proxy for Bottom Pane ────────────────────────
  const getPane2RouterProxy = (realRouter, bottomScope, reduxStore) => {
    if (!realRouter) return null;
    const scopeKey = `${bottomScope.kind}:${bottomScope.cascadeId || ''}`;
    if (cachedPane2RouterProxy && cachedPane2RouterSource === realRouter && cachedPane2RouterScopeKey === scopeKey) {
      return cachedPane2RouterProxy;
    }

    let cachedRawState = null;
    let cachedCleanState = null;
    const stripTabFromState = (st) => {
      if (!st || !st.location?.search || !('tab' in st.location.search)) return st;
      if (st === cachedRawState) return cachedCleanState;
      cachedRawState = st;
      const nextSearch = { ...st.location.search };
      delete nextSearch.tab;
      cachedCleanState = { ...st, location: { ...st.location, search: nextSearch } };
      return cachedCleanState;
    };

    let proxyStore = null;
    if (realRouter.__store) {
      const storeBound = new Map();
      const getCleanFn = () => stripTabFromState(realRouter.__store.get());
      proxyStore = new Proxy(realRouter.__store, {
        get(target, prop) {
          if (prop === 'state') return stripTabFromState(target.state);
          if (prop === 'get') return getCleanFn;
          const v = Reflect.get(target, prop, target);
          if (typeof v !== 'function') return v;
          let bound = storeBound.get(prop);
          if (!bound || bound.__orig !== v) {
            bound = v.bind(target);
            bound.__orig = v;
            storeBound.set(prop, bound);
          }
          return bound;
        },
      });
    }

    const routerBound = new Map();
    const navigateFn = (opts) => {
      // Intercept mQ() tab-switch search updates and route them exclusively to bottomScope
      if (opts && typeof opts === 'object' && typeof opts.search === 'function' && !opts.to) {
        try {
          const probe = opts.search({ tab: '__ag_probe__' });
          if (probe && typeof probe === 'object' && probe.tab !== '__ag_probe__') {
            const nextTabId = probe.tab;
            if (reduxStore && typeof reduxStore.dispatch === 'function' && nextTabId) {
              reduxStore.dispatch({
                type: 'sidePanelV2/setActiveTab',
                payload: { panelScope: bottomScope, tabId: nextTabId },
              });
            }
            return Promise.resolve();
          }
        } catch {}
      }
      return realRouter.navigate(opts);
    };

    cachedPane2RouterSource = realRouter;
    cachedPane2RouterScopeKey = scopeKey;
    cachedPane2RouterProxy = new Proxy(realRouter, {
      get(target, prop) {
        if (prop === 'state') return stripTabFromState(target.state);
        if (prop === '__store' && proxyStore) return proxyStore;
        if (prop === 'navigate') return navigateFn;
        const v = Reflect.get(target, prop, target);
        if (typeof v !== 'function') return v;
        let bound = routerBound.get(prop);
        if (!bound || bound.__orig !== v) {
          bound = v.bind(target);
          bound.__orig = v;
          routerBound.set(prop, bound);
        }
        return bound;
      },
    });
    return cachedPane2RouterProxy;
  };

  // ── Isolated WorkspaceScope Proxy for Bottom Pane (Terminals in Draft Scope) ──
  const getPane2WorkspaceScopeProxy = (realVal, realCascadeId) => {
    if (!realVal) return null;
    if (cachedPane2WsProxy && cachedPane2WsSource === realVal && cachedPane2WsCascadeId === realCascadeId) {
      return cachedPane2WsProxy;
    }
    cachedPane2WsSource = realVal;
    cachedPane2WsCascadeId = realCascadeId;
    cachedPane2WsProxy = {
      ...realVal,
      surface: 'auxPane',
      useWorkspaceScope(convId) {
        // Resolve workspaceUri / terminalAvailable using the REAL conversation ID
        return realVal.useWorkspaceScope(convId || realCascadeId || undefined);
      },
    };
    return cachedPane2WsProxy;
  };

  // ── Same-Plugin Singleton Deduplication ───────────────────────────────────
  const getSidecarIdentity = (tab) => {
    if (!tab) return '';
    if (tab.content?.type === 'sidecarView' && tab.content.sidecarView) {
      const sv = tab.content.sidecarView;
      const norm = normalizeSidecarUrl(sv.url, sv.sidecarId);
      return `${sv.sidecarId || norm.sidecarId}::${sv.path || norm.path}`;
    }
    const parsed = parseSidecarTabId(tab.id);
    if (parsed) return `${parsed.sidecarId}::${parsed.path.replace(/\/+$/, '') || '/'}`;
    return '';
  };

  const deduplicateSamePlugin = (targetPane, incomingTab) => {
    if (!hostBridge?.reduxStore || !currentPrimaryScope || !incomingTab) return;
    const identity = getSidecarIdentity(incomingTab);
    if (!identity) return;
    const st = hostBridge.reduxStore.getState?.()?.sidePanelV2;
    if (!st) return;
    const otherScope = targetPane === 'bottom'
      ? currentPrimaryScope
      : buildBottomScope(currentConvState.convKey, currentPrimaryScope);
    const otherSlice = getPaneSlice(st, otherScope);
    if (!otherSlice?.tabs?.length) return;
    for (let i = 0; i < otherSlice.tabs.length; i += 1) {
      const t = otherSlice.tabs[i];
      if (getSidecarIdentity(t) === identity) {
        const otherPane = targetPane === 'bottom' ? 'top' : 'bottom';
        const wasActive = getActiveTabIdInPane(otherPane) === t.id;
        dispatchInternal({
          type: 'sidePanelV2/clearContent',
          payload: { panelScope: otherScope, tabId: t.id, recordClosed: false },
        });
        if (wasActive) {
          restoreSourcePaneActiveTab(otherPane, t.id);
        }
      }
    }
  };

  // ── Cross-Pane Tab Operations (Works for EVERY Tab Type!) ─────────────────
  const hasTabOrEmptyInPane = (paneId, targetTabId, slice) => {
    let anyTab = false;
    if (Array.isArray(slice?.tabs)) {
      for (let i = 0; i < slice.tabs.length; i += 1) {
        const id = slice.tabs[i]?.id;
        if (!id || id === NEW_TAB_EMPTY_ID) continue;
        anyTab = true;
        if (id === targetTabId) return true;
      }
    }
    const ts = hostBridge?.realTerminalStore;
    if (isMapLike(ts?.processesById)) {
      const wantBottom = paneId === 'bottom';
      for (const entry of iterAllTerminals(ts)) {
        const proc = entry?.proc;
        if (!proc) continue;
        const gKey = resolveTerminalGroupKey(ts, proc);
        if (!gKey) continue;
        if (isTerminalAssignedToBottom(ts, proc) === wantBottom) {
          anyTab = true;
          if (`terminal__${gKey}` === targetTabId) return true;
        }
      }
    }
    // Check cached strip DOM only if not yet matched in Redux/terminals
    try {
      const paneEl = paneId === 'bottom'
        ? (cachedBottomPaneEl && cachedBottomPaneEl.isConnected !== false ? cachedBottomPaneEl : null)
        : (cachedTopPaneEl && cachedTopPaneEl.isConnected !== false ? cachedTopPaneEl : (activeSplitContainerEl || getAuxContainerEl()?.container)?.firstElementChild);
      const btns = paneEl?.querySelectorAll?.('.agy-aux-tab button[data-tab-id]') || [];
      for (let i = 0; i < btns.length; i += 1) {
        const id = btns[i]?.getAttribute?.('data-tab-id') || '';
        if (!id || id === NEW_TAB_EMPTY_ID || isTerminalTabId(id)) continue;
        anyTab = true;
        if (id === targetTabId) return true;
      }
    } catch {}
    return !anyTab;
  };

  const getActiveTabIdInPane = (paneId) => {
    const scope = paneId === 'bottom'
      ? (currentPrimaryScope ? buildBottomScope(currentConvState.convKey, currentPrimaryScope) : null)
      : currentPrimaryScope;
    const st = hostBridge?.reduxStore?.getState?.()?.sidePanelV2;
    const slice = scope ? getPaneSlice(st, scope) : null;
    if (paneId === 'top') {
      const urlTab = hostBridge?.realRouter?.state?.location?.search?.tab;
      if (typeof urlTab === 'string' && urlTab && urlTab !== NEW_TAB_EMPTY_ID) {
        if (hasTabOrEmptyInPane('top', urlTab, slice)) return urlTab;
      }
    }
    if (slice?.activeTabId && slice.activeTabId !== NEW_TAB_EMPTY_ID) {
      return slice.activeTabId;
    }
    // Check cached strip attribute as fallback (zero document-wide querySelector!)
    try {
      const stripEl = paneId === 'bottom'
        ? (cachedBottomStripEl && cachedBottomStripEl.isConnected !== false ? cachedBottomStripEl : null)
        : (cachedTopStripEl && cachedTopStripEl.isConnected !== false ? cachedTopStripEl : null);
      const domId = stripEl?.getAttribute?.('data-active-tab-id') || '';
      if (domId && domId !== NEW_TAB_EMPTY_ID) return domId;
    } catch {}
    return slice?.activeTabId || '';
  };

  const getRemainingTabIdsInPane = (paneId, excludeTabId = '') => {
    const ids = [];
    const seen = new Set();
    const push = (id) => {
      const s = String(id || '').trim();
      if (!s || s === NEW_TAB_EMPTY_ID || s === excludeTabId || seen.has(s)) return;
      seen.add(s);
      ids.push(s);
    };

    if (hostBridge?.reduxStore && currentPrimaryScope) {
      const st = hostBridge.reduxStore.getState?.()?.sidePanelV2;
      const scope = paneId === 'bottom'
        ? buildBottomScope(currentConvState.convKey, currentPrimaryScope)
        : currentPrimaryScope;
      const slice = getPaneSlice(st, scope);
      if (Array.isArray(slice?.tabs)) {
        for (let i = 0; i < slice.tabs.length; i += 1) push(slice.tabs[i]?.id);
      }
    }

    const ts = hostBridge?.realTerminalStore;
    if (isMapLike(ts?.processesById)) {
      const wantBottom = paneId === 'bottom';
      for (const entry of iterAllTerminals(ts)) {
        const proc = entry?.proc;
        if (!proc) continue;
        const gKey = resolveTerminalGroupKey(ts, proc);
        if (!gKey) continue;
        if (isTerminalAssignedToBottom(ts, proc) === wantBottom) push(`terminal__${gKey}`);
      }
    }

    // Also include pinned/host-rendered tabs visible in this pane's DOM strip (excluding moved terminal/tab)
    try {
      const container = activeSplitContainerEl && activeSplitContainerEl.isConnected !== false
        ? activeSplitContainerEl
        : getAuxContainerEl()?.container;
      const { topPane, bottomPane } = resolvePaneElements(container);
      const paneEl = paneId === 'bottom' ? bottomPane : topPane;
      const btns = paneEl?.querySelectorAll?.('.agy-aux-tab button[data-tab-id]') || [];
      for (let i = 0; i < btns.length; i += 1) {
        const id = btns[i]?.getAttribute?.('data-tab-id') || '';
        if (!id || id === excludeTabId || isTerminalTabId(id)) continue;
        push(id);
      }
    } catch {}

    return ids;
  };

  const pickFallbackTabForPane = (paneId, excludedTabId = '') => {
    const remaining = getRemainingTabIdsInPane(paneId, excludedTabId);
    if (remaining.length === 0) return null;
    const remSet = new Set(remaining);
    const mruList = getConvMru()[paneId === 'bottom' ? 'bottom' : 'top'];
    for (let i = 0; i < mruList.length; i += 1) {
      const candidate = mruList[i];
      if (candidate && candidate !== excludedTabId && candidate !== NEW_TAB_EMPTY_ID && remSet.has(candidate)) {
        return candidate;
      }
    }
    return remaining[0];
  };

  const restoreSourcePaneActiveTab = (fromPane, removedTabId) => {
    if (!hostBridge?.reduxStore || !currentPrimaryScope) return;
    const srcScope = fromPane === 'bottom'
      ? buildBottomScope(currentConvState.convKey, currentPrimaryScope)
      : currentPrimaryScope;
    const remaining = getRemainingTabIdsInPane(fromPane, removedTabId);
    if (remaining.length === 0) {
      if (fromPane === 'top') {
        dispatchInternal({
          type: 'sidePanelV2/openNewTabView',
          payload: { panelScope: srcScope },
        });
        if (hostBridge.realRouter?.navigate) {
          try {
            hostBridge.realRouter.navigate({
              search: (prev) => {
                if (!prev || !('tab' in prev)) return prev || {};
                const next = { ...prev };
                delete next.tab;
                return next;
              },
              replace: true,
            });
          } catch {}
        }
      }
      return;
    }
    const fallback = pickFallbackTabForPane(fromPane, removedTabId);
    if (fallback) {
      setActiveTabInPane(fromPane, fallback);
    }
  };

  const getPaneTabCount = (paneId) => {
    return getRemainingTabIdsInPane(paneId).length;
  };

  const findTabInPane = (paneId, tabId) => {
    if (!hostBridge?.reduxStore || !currentPrimaryScope || !tabId) return null;
    const st = hostBridge.reduxStore.getState?.()?.sidePanelV2;
    const scope = paneId === 'bottom'
      ? buildBottomScope(currentConvState.convKey, currentPrimaryScope)
      : currentPrimaryScope;
    const slice = getPaneSlice(st, scope);
    const reduxHit = slice?.tabs?.find((t) => t.id === tabId) || null;
    if (reduxHit) return { kind: 'redux', tab: reduxHit, scope };
    if (isTerminalTabId(tabId)) {
      return { kind: 'terminal', tabId, groupKey: getTerminalKeyFromTabId(tabId), scope };
    }
    // Check if tab came from DOM fiber (e.g., pinned Review / Sidecar tab)
    const D = docOf();
    const btn = D?.querySelector?.(`button[data-tab-id="${CSS?.escape ? CSS.escape(tabId) : tabId}"]`);
    const tabEl = btn?.closest?.('.agy-aux-tab');
    const fiberTab = getTabFiberContent(tabEl);
    if (fiberTab?.content) return { kind: 'fiber', tab: fiberTab, scope };
    return null;
  };

  const getTabFiberContent = (tabEl) => {
    try {
      if (!tabEl) return null;
      let f = getFiber(tabEl);
      for (let i = 0; i < 8 && f; i += 1, f = f.return) {
        const mp = f.memoizedProps;
        if (mp && mp.tab && mp.tab.content) return mp.tab;
      }
    } catch {}
    return null;
  };

  const setActiveTabInPane = (paneId, tabId) => {
    if (!hostBridge?.reduxStore || !currentPrimaryScope) return;
    const scope = paneId === 'bottom'
      ? buildBottomScope(currentConvState.convKey, currentPrimaryScope)
      : currentPrimaryScope;
    if (tabId && tabId !== NEW_TAB_EMPTY_ID) {
      recordTabVisit(paneId, tabId);
    }
    dispatchInternal({
      type: 'sidePanelV2/setActiveTab',
      payload: { panelScope: scope, tabId },
    });
    if (paneId === 'top' && hostBridge.realRouter?.navigate && tabId && tabId !== NEW_TAB_EMPTY_ID) {
      try {
        hostBridge.realRouter.navigate({
          search: (prev) => ({ ...(prev || {}), tab: tabId }),
          replace: true,
        });
      } catch {}
    }
  };

  const moveTabBetweenPanes = (tabId, fromPane, toPane, insertIndex = -1) => {
    if (!hostBridge?.reduxStore || !currentPrimaryScope || !tabId) return false;
    if (fromPane === toPane) return false;

    return batchOps(() => {
      const srcScope = fromPane === 'bottom'
        ? buildBottomScope(currentConvState.convKey, currentPrimaryScope)
        : currentPrimaryScope;
      const dstScope = toPane === 'bottom'
        ? buildBottomScope(currentConvState.convKey, currentPrimaryScope)
        : currentPrimaryScope;

      const found = findTabInPane(fromPane, tabId);
      if (!found) return false;

      const prevSourceActive = getActiveTabIdInPane(fromPane);
      const wasActiveInSource = prevSourceActive === tabId
        || (fromPane === 'top' && hostBridge.realRouter?.state?.location?.search?.tab === tabId);

      // 1. Terminal tab: live PTY reassignment with zero process restart!
      if (found.kind === 'terminal') {
        const ts = hostBridge.realTerminalStore;
        if (!ts) return false;
        ensureTerminalStoreHooked(ts);
        const groupKey = found.groupKey;
        const memberIds = [];
        try {
          for (const entry of iterAllTerminals(ts)) {
            const proc = entry?.proc;
            if (!proc) continue;
            const gk = resolveTerminalGroupKey(ts, proc);
            if (gk === groupKey || proc.terminalId === groupKey) {
              memberIds.push(String(proc.terminalId));
            }
          }
        } catch {}

        if (toPane === 'bottom') {
          bottomTerminalSet.add(groupKey);
          for (let i = 0; i < memberIds.length; i += 1) bottomTerminalSet.add(memberIds[i]);
        } else {
          bottomTerminalSet.delete(groupKey);
          for (let i = 0; i < memberIds.length; i += 1) bottomTerminalSet.delete(memberIds[i]);
        }
        saveCurrentConvState();
        fireTerminalListsChanged(ts);
        setActiveTabInPane(toPane, tabId);
        // Fall back to the last visited (MRU) tab in source pane instead of New Tab screen
        const stAfter = hostBridge.reduxStore.getState?.()?.sidePanelV2;
        const srcSlice = getPaneSlice(stAfter, srcScope);
        if (wasActiveInSource || srcSlice?.activeTabId === tabId || !srcSlice?.activeTabId || srcSlice.activeTabId === NEW_TAB_EMPTY_ID) {
          restoreSourcePaneActiveTab(fromPane, tabId);
        }
        return true;
      }

      // 2. Non-terminal tab (Files, Review, Artifacts, Browser, Subagent, Sidecar/Plugin, etc.)
      const tabObj = found.tab;
      if (!tabObj?.content) return false;

      // Deduplicate same plugin across panes cleanly
      if (tabObj.content.type === 'sidecarView' || isSidecarTabId(tabObj.id)) {
        deduplicateSamePlugin(toPane, tabObj);
      }

      // Add to destination pane via native sidePanelV2/setContent
      dispatchInternal({
        type: 'sidePanelV2/setContent',
        payload: {
          panelScope: dstScope,
          tabId: tabObj.id,
          content: tabObj.content,
          keepOpen: true,
          background: false,
        },
      });

      // Optional insertion index via sidePanelV2/reorderTabs
      if (insertIndex >= 0) {
        const stNow = hostBridge.reduxStore.getState?.()?.sidePanelV2;
        const dstSlice = getPaneSlice(stNow, dstScope);
        if (dstSlice?.tabs?.length) {
          const order = dstSlice.tabs.map((t) => t.id).filter((id) => id !== tabObj.id);
          const clamped = Math.max(0, Math.min(order.length, insertIndex));
          order.splice(clamped, 0, tabObj.id);
          dispatchInternal({
            type: 'sidePanelV2/reorderTabs',
            payload: { panelScope: dstScope, orderedTabIds: order },
          });
        }
      }

      // Remove from source pane (if it was a regular Redux tab)
      if (found.kind === 'redux') {
        dispatchInternal({
          type: 'sidePanelV2/clearContent',
          payload: { panelScope: srcScope, tabId: tabObj.id, recordClosed: false },
        });
      }

      setActiveTabInPane(toPane, tabObj.id);

      // Ensure source pane falls back to the last visited (MRU) remaining tab instead of New Tab screen
      const remainingSrc = getRemainingTabIdsInPane(fromPane, tabObj.id);
      const stFinal = hostBridge.reduxStore.getState?.()?.sidePanelV2;
      const srcSliceFinal = getPaneSlice(stFinal, srcScope);
      const curSrcActive = srcSliceFinal?.activeTabId;
      const stillValid = Boolean(curSrcActive && curSrcActive !== NEW_TAB_EMPTY_ID && remainingSrc.includes(curSrcActive));
      if (wasActiveInSource || !stillValid) {
        restoreSourcePaneActiveTab(fromPane, tabObj.id);
      }
      return true;
    });
  };

  const closeTabInBottomPane = (tabId) => {
    if (!hostBridge?.reduxStore || !currentPrimaryScope || !tabId) return false;
    return batchOps(() => {
      const bScope = buildBottomScope(currentConvState.convKey, currentPrimaryScope);

      if (isTerminalTabId(tabId)) {
        const ts = hostBridge.realTerminalStore;
        const gKey = getTerminalKeyFromTabId(tabId);
        if (ts) {
          // Dispose terminal processes belonging to this group
          try {
            const toDispose = [];
            for (const entry of iterAllTerminals(ts)) {
              const proc = entry?.proc;
              if (!proc) continue;
              const gk = resolveTerminalGroupKey(ts, proc);
              if (gk === gKey || proc.terminalId === gKey) toDispose.push(proc);
            }
            for (let i = 0; i < toDispose.length; i += 1) {
              const proc = toDispose[i];
              bottomTerminalSet.delete(String(proc.terminalId));
              try { ts.detach?.(proc.terminalId); } catch {}
              try { proc.dispose?.(); } catch {}
            }
          } catch {}
          bottomTerminalSet.delete(gKey);
          saveCurrentConvState();
          fireTerminalListsChanged(ts);
        }
      } else {
        dispatchInternal({
          type: 'sidePanelV2/clearContent',
          payload: { panelScope: bScope, tabId, recordClosed: true },
        });
      }

      // Check remaining tabs in bottom pane -> auto-collapse if empty
      const remaining = getPaneTabCount('bottom');
      if (remaining === 0) {
        collapseSplit({ migrateTabs: false });
        return true;
      }

      // Focus last visited (MRU) remaining tab in bottom pane
      const st = hostBridge.reduxStore.getState?.()?.sidePanelV2;
      const bSlice = getPaneSlice(st, bScope);
      if (!bSlice || !bSlice.activeTabId || bSlice.activeTabId === tabId) {
        const nextId = pickFallbackTabForPane('bottom', tabId) || NEW_TAB_EMPTY_ID;
        setActiveTabInPane('bottom', nextId);
      }
      return true;
    });
  };

  const migrateBottomTabsToTop = () => {
    if (!hostBridge?.reduxStore || !currentPrimaryScope) return;
    batchOps(() => {
      const st = hostBridge.reduxStore.getState?.()?.sidePanelV2;
      const bScope = buildBottomScope(currentConvState.convKey, currentPrimaryScope);
      const bSlice = getPaneSlice(st, bScope);

      // 1. Move all non-terminal tabs from bottom -> top losslessly
      if (bSlice?.tabs?.length) {
        const tabsCopy = bSlice.tabs.slice();
        for (let i = 0; i < tabsCopy.length; i += 1) {
          const t = tabsCopy[i];
          if (!t?.content) continue;
          dispatchInternal({
            type: 'sidePanelV2/setContent',
            payload: {
              panelScope: currentPrimaryScope,
              tabId: t.id,
              content: t.content,
              keepOpen: true,
              background: true,
            },
          });
        }
        dispatchInternal({
          type: 'sidePanelV2/clearTree',
          payload: { panelScope: bScope },
        });
      }

      // 2. Return all bottom terminals to top losslessly (zero PTY kill!)
      if (bottomTerminalSet.size > 0) {
        bottomTerminalSet.clear();
        if (hostBridge.realTerminalStore) {
          fireTerminalListsChanged(hostBridge.realTerminalStore);
        }
      }
    });
  };

  const closeBottomPaneTabs = () => {
    if (!hostBridge?.reduxStore && !hostBridge?.realTerminalStore) return;
    batchOps(() => {
      const bScope = currentPrimaryScope
        ? buildBottomScope(currentConvState.convKey, currentPrimaryScope)
        : null;

      // 1. Close all non-terminal Redux tabs in the bottom pane (do NOT migrate to top)
      if (hostBridge?.reduxStore && bScope) {
        const st = hostBridge.reduxStore.getState?.()?.sidePanelV2;
        const bSlice = getPaneSlice(st, bScope);
        if (bSlice?.tabs?.length) {
          const tabsCopy = bSlice.tabs.slice();
          for (let i = 0; i < tabsCopy.length; i += 1) {
            const tabId = tabsCopy[i]?.id;
            if (!tabId || tabId === NEW_TAB_EMPTY_ID) continue;
            dispatchInternal({
              type: 'sidePanelV2/clearContent',
              payload: { panelScope: bScope, tabId, recordClosed: true },
            });
          }
        }
        if (bSlice) {
          dispatchInternal({
            type: 'sidePanelV2/clearTree',
            payload: { panelScope: bScope },
          });
        }
      }

      // 2. Dispose all terminals owned by the bottom pane (leave top pane terminals untouched)
      if (bottomTerminalSet.size > 0) {
        const ts = hostBridge?.realTerminalStore;
        if (ts) {
          try {
            const toDispose = [];
            for (const entry of iterAllTerminals(ts)) {
              const proc = entry?.proc;
              if (!proc) continue;
              const tid = String(proc.terminalId);
              const gk = resolveTerminalGroupKey(ts, proc);
              if (bottomTerminalSet.has(tid) || (gk && bottomTerminalSet.has(gk))) {
                toDispose.push(proc);
              }
            }
            for (let i = 0; i < toDispose.length; i += 1) {
              const proc = toDispose[i];
              try { ts.detach?.(proc.terminalId); } catch {}
              try { proc.dispose?.(); } catch {}
            }
          } catch {}
          bottomTerminalSet.clear();
          fireTerminalListsChanged(ts);
        } else {
          bottomTerminalSet.clear();
        }
      }

      // 3. Clear bottom pane MRU history for this conversation
      const mru = mruByConv.get(currentConvState.convKey);
      if (mru) mru.bottom = [];
    });
  };

  // ── Split State Transitions ───────────────────────────────────────────────
  const notifyController = () => {
    if (activeController) {
      try {
        if (activeController.state?.hasError) {
          activeController.state = { hasError: false };
        }
        activeController.forceUpdate?.();
      } catch {}
    } else {
      patchGzeFiber();
      if (hostBridge) triggerGzeRerender(hostBridge);
    }
    scheduleLayout();
  };

  const activateSplit = ({ tabId, fromPane = 'top', position = 'bottom', ratio } = {}) => {
    if (destroyed || !enabled) return false;
    return batchOps(() => {
      const bridge = discoverHostBridge();
      const convKey = buildConvKey(currentPrimaryScope);
      if (currentConvState.convKey !== convKey) activateConvState(convKey);

      const wasSplit = currentConvState.split;
      const preSplitTopActive = !wasSplit ? getActiveTabIdInPane('top') : '';
      const containerRect = (activeSplitContainerEl || getAuxContainerEl()?.container)?.getBoundingClientRect?.();
      const availH = containerRect?.height || 0;
      const availW = containerRect?.width || 0;

      currentConvState.split = true;
      if (ratio !== undefined) {
        currentConvState.ratio = clampRatio(ratio, availH);
        currentConvState.hasCustomRatio = true;
      }
      currentConvState.focusedPane = position === 'top' ? 'top' : 'bottom';
      if (currentConvState.focusedPane === 'bottom') {
        lastGesturePane = 'bottom';
        lastBottomGestureAt = Date.now();
      }

      if (bridge?.reduxStore && currentPrimaryScope) {
        const bScope = buildBottomScope(convKey, currentPrimaryScope);
        if (tabId) {
          if (position === 'bottom') {
            if (fromPane === 'top') {
              moveTabBetweenPanes(tabId, 'top', 'bottom');
            } else {
              setActiveTabInPane('bottom', tabId);
            }
          } else if (position === 'top') {
            if (!wasSplit) {
              // Dragged a tab to the TOP half while unsplit -> keep dragged tab on top,
              // move another open tab (if any) to bottom, or open New Tab launcher on bottom.
              const otherTabId = pickFallbackTabForPane('top', tabId);
              if (otherTabId) {
                moveTabBetweenPanes(otherTabId, 'top', 'bottom');
              } else {
                dispatchInternal({
                  type: 'sidePanelV2/openNewTabView',
                  payload: { panelScope: bScope },
                });
              }
              setActiveTabInPane('top', tabId);
            } else if (fromPane === 'bottom') {
              moveTabBetweenPanes(tabId, 'bottom', 'top');
            } else {
              setActiveTabInPane('top', tabId);
            }
          }
        } else if (!wasSplit) {
          // Split via button with no specific tab -> open full New Tab launcher in bottom pane
          const st = bridge.reduxStore.getState?.()?.sidePanelV2;
          const bSlice = getPaneSlice(st, bScope);
          if (!bSlice?.tabs?.length && bottomTerminalSet.size === 0) {
            dispatchInternal({
              type: 'sidePanelV2/openNewTabView',
              payload: { panelScope: bScope },
            });
          }
        }
      }

      // Smart initial ratio: when starting multitasking from Usage Monitor, size Usage Monitor's
      // pane so the full Live Overview (metrics + context window + quotas) stays visible.
      if (!wasSplit && ratio === undefined && !currentConvState.hasCustomRatio) {
        const postTopActive = getActiveTabIdInPane('top');
        const postBotActive = getActiveTabIdInPane('bottom');
        const topHasUm = isUsageMonitorTabId(postTopActive) || (isUsageMonitorTabId(preSplitTopActive) && !isUsageMonitorTabId(postBotActive));
        const botHasUm = isUsageMonitorTabId(postBotActive);
        if (topHasUm) {
          currentConvState.ratio = computeUsageMonitorLiveRatio(availH, availW, 'top');
        } else if (botHasUm) {
          currentConvState.ratio = computeUsageMonitorLiveRatio(availH, availW, 'bottom');
        }
      }

      saveCurrentConvState();
      notifyController();
      if (!wasSplit) animatePaneOpen();
      return true;
    });
  };

  const collapseSplit = ({ migrateTabs = false } = {}) => {
    if (!currentConvState.split) return true;
    return batchOps(() => {
      if (migrateTabs) migrateBottomTabsToTop();
      else closeBottomPaneTabs();
      currentConvState.split = false;
      currentConvState.ratio = DEFAULT_RATIO;
      currentConvState.hasCustomRatio = false;
      currentConvState.focusedPane = 'top';
      lastGesturePane = 'top';
      lastKeyTarget = null;
      cachedBottomPaneEl = null;
      cachedBottomStripEl = null;
      saveCurrentConvState();
      notifyController();
      schedulePostCommitResize();
      return true;
    });
  };

  const unsplit = ({ migrateTabs = false } = {}) => collapseSplit({ migrateTabs: Boolean(migrateTabs) });

  const swap = () => {
    if (!currentConvState.split) return false;
    return batchOps(() => {
      const bridge = discoverHostBridge();
      if (bridge?.reduxStore && currentPrimaryScope) {
        const st = bridge.reduxStore.getState?.()?.sidePanelV2;
        const topScope = currentPrimaryScope;
        const bScope = buildBottomScope(currentConvState.convKey, currentPrimaryScope);
        const topSlice = getPaneSlice(st, topScope);
        const botSlice = getPaneSlice(st, bScope);

        const topTabs = (topSlice?.tabs || []).slice();
        const botTabs = (botSlice?.tabs || []).slice();
        const topActive = topSlice?.activeTabId;
        const botActive = botSlice?.activeTabId;

        // Clear both slices and re-populate swapped
        for (let i = 0; i < topTabs.length; i += 1) {
          dispatchInternal({
            type: 'sidePanelV2/clearContent',
            payload: { panelScope: topScope, tabId: topTabs[i].id, recordClosed: false },
          });
        }
        for (let i = 0; i < botTabs.length; i += 1) {
          dispatchInternal({
            type: 'sidePanelV2/clearContent',
            payload: { panelScope: bScope, tabId: botTabs[i].id, recordClosed: false },
          });
        }

        for (let i = 0; i < botTabs.length; i += 1) {
          dispatchInternal({
            type: 'sidePanelV2/setContent',
            payload: { panelScope: topScope, tabId: botTabs[i].id, content: botTabs[i].content, keepOpen: true, background: true },
          });
        }
        for (let i = 0; i < topTabs.length; i += 1) {
          dispatchInternal({
            type: 'sidePanelV2/setContent',
            payload: { panelScope: bScope, tabId: topTabs[i].id, content: topTabs[i].content, keepOpen: true, background: true },
          });
        }

        // Swap terminal assignments live
        const ts = bridge.realTerminalStore;
        if (isMapLike(ts?.processesById)) {
          ensureTerminalStoreHooked(ts);
          const nextBottom = new Set();
          for (const entry of iterAllTerminals(ts)) {
            const proc = entry?.proc;
            if (!proc) continue;
            if (!isTerminalAssignedToBottom(ts, proc)) {
              nextBottom.add(String(proc.terminalId));
              const gk = resolveTerminalGroupKey(ts, proc);
              if (gk) nextBottom.add(gk);
            }
          }
          bottomTerminalSet.clear();
          for (const id of nextBottom) bottomTerminalSet.add(id);
          fireTerminalListsChanged(ts);
        }

        // Swap MRU histories cleanly
        const mru = getConvMru();
        const prevTopMru = mru.top;
        mru.top = mru.bottom;
        mru.bottom = prevTopMru;

        // Restore active tabs swapped
        if (botActive) setActiveTabInPane('top', botActive);
        else if (botTabs[0]) setActiveTabInPane('top', botTabs[0].id);
        else dispatchInternal({ type: 'sidePanelV2/openNewTabView', payload: { panelScope: topScope } });

        if (topActive) setActiveTabInPane('bottom', topActive);
        else if (topTabs[0]) setActiveTabInPane('bottom', topTabs[0].id);
        else dispatchInternal({ type: 'sidePanelV2/openNewTabView', payload: { panelScope: bScope } });
      }

      currentConvState.ratio = clampRatio(1 - currentConvState.ratio);
      currentConvState.focusedPane = currentConvState.focusedPane === 'top' ? 'bottom' : 'top';
      saveCurrentConvState();
      notifyController();
      return true;
    });
  };

  const setRatio = (ratio) => {
    const availH = activeSplitContainerEl?.getBoundingClientRect?.()?.height || 0;
    currentConvState.ratio = clampRatio(ratio, availH);
    currentConvState.hasCustomRatio = true;
    saveCurrentConvState();
    applyRatioToContainer(currentConvState.ratio);
    schedulePostCommitResize();
    return currentConvState.ratio;
  };

  const focusPane = (paneId) => {
    const next = paneId === 'bottom' && currentConvState.split ? 'bottom' : 'top';
    if (currentConvState.focusedPane !== next) {
      currentConvState.focusedPane = next;
      // Deferred persistence: switching focus between panes triggers ZERO synchronous localStorage I/O
      saveCurrentConvState(true);
      if (activeSplitContainerEl) {
        setAttrIfChanged(activeSplitContainerEl, 'data-ag-ss-focused', next);
      }
    }
    return next;
  };

  const ensureBottomPaneNotBlank = () => {
    if (!currentConvState.split || !hostBridge?.reduxStore || !currentPrimaryScope) return;
    const bScope = buildBottomScope(currentConvState.convKey, currentPrimaryScope);
    const st = hostBridge.reduxStore.getState?.()?.sidePanelV2;
    const bSlice = getPaneSlice(st, bScope);
    if (!bSlice && bottomTerminalSet.size === 0) {
      setTimeout(() => {
        if (!destroyed && enabled && currentConvState.split && hostBridge?.reduxStore && currentPrimaryScope) {
          const curSt = hostBridge.reduxStore.getState?.()?.sidePanelV2;
          const curSlice = getPaneSlice(curSt, bScope);
          if (!curSlice) {
            dispatchInternal({
              type: 'sidePanelV2/openNewTabView',
              payload: { panelScope: bScope },
            });
          }
        }
      }, 0);
    }
  };

  const onSashDoubleClick = (ev) => {
    ev.preventDefault?.();
    setRatio(DEFAULT_RATIO);
  };

  const getStaticSashVNode = () => {
    const elType = hostBridge?.reactElType || Symbol.for('react.element');
    if (cachedSashVNode && cachedSashElType === elType) return cachedSashVNode;
    cachedSashElType = elType;
    cachedSashVNode = createEl(
      'div',
      {
        id: SASH_ID,
        key: 'sash',
        className: 'ag-ss-sash',
        role: 'separator',
        tabIndex: 0,
        'aria-orientation': 'horizontal',
        'aria-label': 'Resize split sidebar panes',
        title: 'Drag to resize (double-click to reset 50/50, hold Alt for free resize)',
        'data-ag-owned': '1',
        'data-browser-occluder': 'true',
        onPointerDown: onSashPointerDown,
        onDoubleClick: onSashDoubleClick,
        onKeyDown: onSashKeyDown,
      },
      createEl('div', { className: 'ag-ss-sash-line', 'data-ag-owned': '1' }),
      createEl('div', { className: 'ag-ss-sash-pill', 'data-ag-owned': '1' })
    );
    return cachedSashVNode;
  };

  // ── React 18 Zero-Remount AuxSplitController Class Component ──────────────
  function AuxSplitController(props) {
    this.props = props;
    this.state = { hasError: false };
    this._lastEnabled = false;
    this._lastSplit = false;
    this._lastConvKey = '';
    this._lastRouter = null;
    this._lastTermStore = null;
    this._lastWsVal = null;
  }
  AuxSplitController.prototype.isReactComponent = {};
  AuxSplitController.getDerivedStateFromError = function () {
    return { hasError: true };
  };
  AuxSplitController.prototype.componentDidCatch = function () {
    // Isolate secondary pane errors so the primary right sidebar never goes blank.
  };
  AuxSplitController.prototype.shouldComponentUpdate = function (nextProps, nextState) {
    const nextEnabled = !destroyed && enabled;
    const nextSplit = Boolean(currentConvState.split);
    const nextConvKey = buildConvKey(nextProps?.primaryScope);
    if (
      Boolean(nextState?.hasError) !== Boolean(this.state?.hasError) ||
      nextEnabled !== this._lastEnabled ||
      nextSplit !== this._lastSplit ||
      nextConvKey !== this._lastConvKey ||
      nextProps?.cascadeId !== this.props?.cascadeId ||
      nextProps?.Hze !== this.props?.Hze ||
      nextProps?.DMb !== this.props?.DMb ||
      !isSamePanelScope(nextProps?.primaryScope, this.props?.primaryScope) ||
      hostBridge?.realRouter !== this._lastRouter ||
      hostBridge?.realTerminalStore !== this._lastTermStore ||
      hostBridge?.realWorkspaceScopeVal !== this._lastWsVal
    ) {
      return true;
    }
    return false;
  };
  AuxSplitController.prototype.forceUpdate = function () {
    try { this.updater?.enqueueForceUpdate?.(this, null, 'forceUpdate'); } catch {}
  };
  AuxSplitController.prototype.componentDidMount = function () {
    activeController = this;
    ensureBottomPaneNotBlank();
    scheduleLayout();
  };
  AuxSplitController.prototype.componentDidUpdate = function () {
    activeController = this;
    ensureBottomPaneNotBlank();
    scheduleLayout();
  };
  AuxSplitController.prototype.componentWillUnmount = function () {
    if (activeController === this) activeController = null;
  };
  AuxSplitController.prototype.render = function () {
    const curEnabled = !destroyed && enabled;
    const curSplit = Boolean(currentConvState.split);
    this._lastEnabled = curEnabled;
    this._lastSplit = curSplit;
    this._lastRouter = hostBridge?.realRouter || null;
    this._lastTermStore = hostBridge?.realTerminalStore || null;
    this._lastWsVal = hostBridge?.realWorkspaceScopeVal || null;
    if (!curEnabled || !curSplit || this.state?.hasError) {
      this._lastConvKey = '';
      return null;
    }
    const { primaryScope, cascadeId, Hze, DMb } = this.props || {};
    if (!Hze || !primaryScope) {
      this._lastConvKey = '';
      return null;
    }

    const convKey = buildConvKey(primaryScope);
    this._lastConvKey = convKey;
    const bottomScope = buildBottomScope(convKey, primaryScope);

    // Build standalone Bottom SidePanel wrapped in isolated Context Providers
    let paneContent = createEl(Hze, { panelScope: bottomScope });
    if (DMb) {
      paneContent = createEl(DMb, { value: cascadeId }, paneContent);
    }
    if (hostBridge?.workspaceScopeCtx && hostBridge.realWorkspaceScopeVal) {
      const wsProxy = getPane2WorkspaceScopeProxy(hostBridge.realWorkspaceScopeVal, cascadeId);
      paneContent = createEl(hostBridge.workspaceScopeCtx.Provider, { value: wsProxy }, paneContent);
    }
    if (hostBridge?.terminalCtx && hostBridge.realTerminalStore) {
      const termProxy = getPane2TerminalStoreProxy(hostBridge.realTerminalStore, convKey);
      paneContent = createEl(hostBridge.terminalCtx.Provider, { value: termProxy }, paneContent);
    }
    if (hostBridge?.routerCtx && hostBridge.realRouter) {
      const routerProxy = getPane2RouterProxy(hostBridge.realRouter, bottomScope, hostBridge.reduxStore);
      paneContent = createEl(hostBridge.routerCtx.Provider, { value: routerProxy }, paneContent);
    }

    const bottomPaneNode = createEl(
      'div',
      {
        key: `bottom-${convKey}`,
        className: 'ag-ss-pane ag-ss-pane-bottom',
        'data-ag-ss-pane': 'bottom',
        'data-ag-ss-scope-key': convKey,
      },
      paneContent
    );

    return [getStaticSashVNode(), bottomPaneNode];
  };

  // ── Zero-Remount Gze Fiber Wrapper ────────────────────────────────────────
  const triggerGzeRerender = (bridge) => {
    if (!bridge?.gzeFiber || !bridge?.reduxStore) return false;
    try {
      // Find useSyncExternalStore hooks on Gze (T2 / oQ) and nudge BOTH queue.value AND
      // memoizedState so React 18's updateSyncExternalStore sees a real snapshot change
      // (otherwise renderWithHooks bails out after calling our wrapper!).
      const fibers = [bridge.gzeFiber, bridge.gzeFiber.alternate].filter(Boolean);
      const sentinel = Symbol('ag-aux-split-nudge');
      let nudged = false;
      for (let i = 0; i < fibers.length; i += 1) {
        for (let h = fibers[i].memoizedState; h; h = h.next) {
          if (h.queue && typeof h.queue.getSnapshot === 'function') {
            h.queue.value = sentinel;
            h.memoizedState = sentinel;
            nudged = true;
          }
        }
      }
      if (nudged) {
        // React-Redux Provider skips notifying nested useSelector subscribers when an unknown
        // action leaves store.getState() unchanged, so notify nested subs directly when available.
        if (typeof bridge.reduxSubscription?.notifyNestedSubs === 'function') {
          bridge.reduxSubscription.notifyNestedSubs();
        } else {
          bridge.reduxStore.dispatch({ type: '@@ag-prism/aux-split-sync' });
        }
        return true;
      }
    } catch {}
    return false;
  };

  const makeWrappedGze = (originalGze) => {
    function AgPrismAuxSplitGzeWrapper(props) {
      const tree = originalGze(props);
      if (destroyed || !enabled || !tree || typeof tree !== 'object' || !tree.props) {
        return tree;
      }
      const rawChild = tree.props.children;
      const firstEl = Array.isArray(rawChild) ? rawChild[0] : rawChild;
      if (!firstEl || typeof firstEl !== 'object' || !firstEl.props) return tree;

      const DMb = firstEl.type;
      const cascadeId = typeof firstEl.props.value === 'string' ? firstEl.props.value : '';
      const hzeEl = firstEl.props.children;
      const Hze = hzeEl && typeof hzeEl === 'object' ? hzeEl.type : null;
      const primaryScope = hzeEl?.props?.panelScope || null;

      if (hostBridge) {
        if (tree.$$typeof) hostBridge.reactElType = tree.$$typeof;
        if (DMb) hostBridge.DMb = DMb;
        if (Hze) hostBridge.Hze = Hze;
      }

      if (primaryScope) {
        const nextConvKey = buildConvKey(primaryScope);
        currentPrimaryScope = primaryScope;
        currentCascadeId = cascadeId;
        if (nextConvKey !== lastConvKey) {
          lastConvKey = nextConvKey;
          activateConvState(nextConvKey);
          if (hostBridge?.realTerminalStore) {
            const ts = hostBridge.realTerminalStore;
            setTimeout(() => { if (!destroyed && enabled) fireTerminalListsChanged(ts); }, 0);
          }
        }
      }

      // Preserve child[0] (exact DMb -> Hze element, key=null) so Pane 1 NEVER unmounts!
      const ctrlEl = createEl(AuxSplitController, {
        key: SPLIT_CTRL_KEY,
        primaryScope,
        cascadeId,
        Hze,
        DMb,
      });

      const nextProps = {
        ...tree.props,
        'data-ag-ss-split': currentConvState.split ? '1' : '0',
        'data-ag-ss-focused': currentConvState.focusedPane,
        children: [firstEl, ctrlEl],
      };
      return { ...tree, props: nextProps };
    }
    AgPrismAuxSplitGzeWrapper.__agPrismWrapped = true;
    AgPrismAuxSplitGzeWrapper.__agPrismOriginal = originalGze;
    return AgPrismAuxSplitGzeWrapper;
  };

  const shouldRouteDispatchToBottom = () => {
    if (bypassDispatchRewrite || destroyed || !enabled || !currentConvState.split || !currentPrimaryScope) return false;
    if (currentConvState.focusedPane !== 'bottom' || lastGesturePane !== 'bottom') return false;
    const bScope = buildBottomScope(currentConvState.convKey, currentPrimaryScope);
    const st = hostBridge?.reduxStore?.getState?.()?.sidePanelV2;
    const bSlice = getPaneSlice(st, bScope);
    if (bSlice?.activeTabId === NEW_TAB_EMPTY_ID) return true;
    return Date.now() - lastBottomGestureAt < 3500;
  };

  const ensureReduxDispatchHooked = (bridge) => {
    const store = bridge?.reduxStore;
    if (!store || typeof store.dispatch !== 'function' || reduxDispatchHookedStore === store) return;
    unhookReduxDispatch();
    hadOwnReduxDispatch = Object.prototype.hasOwnProperty.call(store, 'dispatch');
    origOwnReduxDispatch = hadOwnReduxDispatch ? store.dispatch : null;
    const boundDispatch = store.dispatch.bind(store);
    origReduxDispatch = boundDispatch;
    reduxDispatchHookedStore = store;

    store.dispatch = function hookedAuxSplitDispatch(action) {
      // O(1) fast-path: 99.99% of Redux actions exit on 4 primitive checks without touching getState() or Date.now()
      if (
        !bypassDispatchRewrite &&
        currentConvState.split &&
        currentConvState.focusedPane === 'bottom' &&
        lastGesturePane === 'bottom' &&
        action &&
        typeof action === 'object'
      ) {
        const type = action.type;
        if (
          type === 'sidePanelV2/setContent' ||
          type === 'sidePanelV2/openNewTabView' ||
          type === 'sidePanelV2/setActiveTab'
        ) {
          const p = action.payload;
          if (p && isSamePanelScope(p.panelScope, currentPrimaryScope) && shouldRouteDispatchToBottom()) {
            const bScope = buildBottomScope(currentConvState.convKey, currentPrimaryScope);
            if (type === 'sidePanelV2/openNewTabView' || (type === 'sidePanelV2/setActiveTab' && p.tabId === NEW_TAB_EMPTY_ID)) {
              const topPrevActive = getActiveTabIdInPane('top');
              const rewritten = { ...action, payload: { ...p, panelScope: bScope } };
              const res = boundDispatch(rewritten);
              if (topPrevActive && topPrevActive !== NEW_TAB_EMPTY_ID) {
                setTimeout(() => {
                  if (destroyed || !enabled || !currentConvState.split) return;
                  const urlTab = hostBridge?.realRouter?.state?.location?.search?.tab;
                  if (!urlTab || urlTab === NEW_TAB_EMPTY_ID) {
                    setActiveTabInPane('top', topPrevActive);
                  }
                }, 0);
              }
              return res;
            }
            if (type === 'sidePanelV2/setContent' && !p.background) {
              const topPrevActive = getActiveTabIdInPane('top');
              const tabId = p.tabId;
              if (p.content?.type === 'sidecarView' || isSidecarTabId(tabId)) {
                deduplicateSamePlugin('bottom', { id: tabId, content: p.content });
              }
              if (tabId && tabId !== NEW_TAB_EMPTY_ID) {
                recordTabVisit('bottom', tabId);
              }
              const rewritten = { ...action, payload: { ...p, panelScope: bScope } };
              const res = boundDispatch(rewritten);
              // Global YU() may also navigate realRouter's URL ?tab= to the newly opened tab;
              // restore Top Pane's previous active tab and URL ?tab= if hijacked.
              if (topPrevActive && topPrevActive !== tabId) {
                const restoreTop = () => {
                  if (destroyed || !enabled || !currentConvState.split || !hostBridge?.reduxStore || !currentPrimaryScope) return;
                  const stNow = hostBridge.reduxStore.getState?.()?.sidePanelV2;
                  const topSlice = getPaneSlice(stNow, currentPrimaryScope);
                  const urlTab = hostBridge.realRouter?.state?.location?.search?.tab;
                  if (topSlice?.activeTabId === tabId || urlTab === tabId) {
                    setActiveTabInPane('top', topPrevActive);
                  }
                };
                restoreTop();
                setTimeout(restoreTop, 0);
              }
              return res;
            }
          }
        }
      }
      return boundDispatch(action);
    };
  };

  const unhookReduxDispatch = () => {
    if (!reduxDispatchHookedStore) return;
    const store = reduxDispatchHookedStore;
    try {
      if (hadOwnReduxDispatch) store.dispatch = origOwnReduxDispatch;
      else delete store.dispatch;
    } catch {}
    reduxDispatchHookedStore = null;
    origReduxDispatch = null;
    hadOwnReduxDispatch = false;
    origOwnReduxDispatch = null;
  };

  const ensureRouterSubscription = (bridge) => {
    if (routerUnsub || !bridge?.realRouter?.__store?.subscribe) return;
    const seedTab = bridge.realRouter?.state?.location?.search?.tab;
    if (typeof seedTab === 'string' && seedTab) recordTabVisit('top', seedTab);
    try {
      routerUnsub = bridge.realRouter.__store.subscribe(() => {
        if (destroyed || !enabled) return;
        const tab = bridge.realRouter?.state?.location?.search?.tab;
        if (typeof tab === 'string' && tab && tab !== NEW_TAB_EMPTY_ID) {
          recordTabVisit('top', tab);
        }
      });
    } catch {}
  };

  const patchGzeFiber = () => {
    const bridge = discoverHostBridge();
    if (!bridge?.gzeFiber) return false;
    const f = bridge.gzeFiber;
    if (!f.type?.__agPrismWrapped) {
      const orig = f.elementType || f.type;
      bridge.originalGze = orig;
      const wrapped = makeWrappedGze(orig);
      f.type = wrapped;
      if (f.alternate) f.alternate.type = wrapped;
      triggerGzeRerender(bridge);
    }
    ensureReduxDispatchHooked(bridge);
    ensureReduxSubscription(bridge);
    ensureRouterSubscription(bridge);
    const curTop = getActiveTabIdInPane('top');
    if (curTop) recordTabVisit('top', curTop);
    return true;
  };

  const unpatchGzeFiber = () => {
    if (reduxUnsub) {
      try { reduxUnsub(); } catch {}
      reduxUnsub = null;
    }
    if (routerUnsub) {
      try { routerUnsub(); } catch {}
      routerUnsub = null;
    }
    unhookReduxDispatch();
    lastReduxSidePanelRef = null;
    if (!hostBridge?.gzeFiber) return;
    const f = hostBridge.gzeFiber;
    const orig = hostBridge.originalGze || f.elementType;
    try {
      if (orig) {
        f.type = orig;
        if (f.alternate) f.alternate.type = orig;
        triggerGzeRerender(hostBridge);
      }
    } catch {}
    hostBridge = null;
    activeController = null;
  };

  // ── O(1) Redux Subscription (Replaces document.body MutationObserver!) ────
  const ensureReduxSubscription = (bridge) => {
    if (reduxUnsub || !bridge?.reduxStore?.subscribe) return;
    lastReduxSidePanelRef = bridge.reduxStore.getState?.()?.sidePanelV2 || null;
    reduxUnsub = bridge.reduxStore.subscribe(() => {
      if (destroyed || !enabled) return;
      const sp = bridge.reduxStore.getState?.()?.sidePanelV2;
      if (sp === lastReduxSidePanelRef) return;
      lastReduxSidePanelRef = sp;
      if (suppressReduxSyncDepth > 0 || !currentPrimaryScope) return;

      // Record MRU active tab visits for both panes (even while unsplit so dragging a new tab falls back cleanly!)
      const topSlice = getPaneSlice(sp, currentPrimaryScope);
      if (topSlice?.activeTabId && topSlice.activeTabId !== NEW_TAB_EMPTY_ID) {
        recordTabVisit('top', topSlice.activeTabId);
      }
      if (!currentConvState.split) return;

      const bScope = buildBottomScope(currentConvState.convKey, currentPrimaryScope);
      const botSlice = getPaneSlice(sp, bScope);
      if (botSlice?.activeTabId && botSlice.activeTabId !== NEW_TAB_EMPTY_ID) {
        recordTabVisit('bottom', botSlice.activeTabId);
      }

      const topTabs = topSlice?.tabs || null;
      const botTabs = botSlice?.tabs || null;
      const tabsChanged = topTabs !== lastTopTabsRef || botTabs !== lastBotTabsRef;
      lastTopTabsRef = topTabs;
      lastBotTabsRef = botTabs;

      // Only run same-plugin dedup when tabs array reference actually changed, with lazy Map allocation
      if (tabsChanged && topTabs?.length && botTabs?.length) {
        let topSc = null;
        for (let i = 0; i < topTabs.length; i += 1) {
          const t = topTabs[i];
          if (t?.content?.type !== 'sidecarView' && !isSidecarTabId(t?.id)) continue;
          const id = getSidecarIdentity(t);
          if (id) {
            if (!topSc) topSc = new Map();
            topSc.set(id, t);
          }
        }
        if (topSc) {
          for (let i = 0; i < botTabs.length; i += 1) {
            const bt = botTabs[i];
            if (bt?.content?.type !== 'sidecarView' && !isSidecarTabId(bt?.id)) continue;
            const id = getSidecarIdentity(bt);
            if (id && topSc.has(id)) {
              const removeFromTop = currentConvState.focusedPane === 'bottom';
              const rmScope = removeFromTop ? currentPrimaryScope : bScope;
              const rmTabId = removeFromTop ? topSc.get(id).id : bt.id;
              setTimeout(() => {
                if (!destroyed && enabled && hostBridge?.reduxStore) {
                  dispatchInternal({
                    type: 'sidePanelV2/clearContent',
                    payload: { panelScope: rmScope, tabId: rmTabId, recordClosed: false },
                  });
                }
              }, 0);
              break;
            }
          }
        }
      }

      if (
        tabsChanged ||
        !activeSplitContainerEl ||
        activeSplitContainerEl.isConnected === false ||
        !bottomActionBtnHost ||
        bottomActionBtnHost.isConnected === false
      ) {
        scheduleLayout();
      }
    });
  };

  // ── Per-Pane Header Action Buttons (Split Down / Swap / Close Split) ──────
  const makeHeaderBtn = (kind, label, onClick) => {
    const D = docOf();
    const btn = D.createElement('button');
    btn.type = 'button';
    btn.className = `ag-ss-hdr-btn ag-ss-hdr-${kind}`;
    btn.setAttribute('data-ag-owned', '1');
    btn.setAttribute('aria-label', label);
    btn.setAttribute('title', label);
    const icon = makeSvgIcon(kind, 13);
    if (icon) btn.appendChild(icon);
    btn.addEventListener('pointerdown', (ev) => { ev.stopPropagation?.(); });
    btn.addEventListener('click', (ev) => {
      ev.preventDefault?.();
      ev.stopPropagation?.();
      onClick();
    });
    return btn;
  };

  const syncHeaderActionClusters = (container, topPane, bottomPane) => {
    const D = docOf();
    if (!D || !container) return;

    const topScopeEl = topPane || container.firstElementChild;
    let topStrip = cachedTopStripEl;
    if (!topStrip || topStrip.isConnected === false || !topScopeEl?.contains?.(topStrip)) {
      topStrip = topScopeEl?.querySelector?.('[data-side-panel-strip="true"]') || null;
      cachedTopStripEl = topStrip;
    }

    let bottomStrip = null;
    if (bottomPane) {
      bottomStrip = cachedBottomStripEl;
      if (!bottomStrip || bottomStrip.isConnected === false || !bottomPane.contains?.(bottomStrip)) {
        bottomStrip = bottomPane.querySelector?.('[data-side-panel-strip="true"]') || null;
        cachedBottomStripEl = bottomStrip;
      }
    } else {
      cachedBottomStripEl = null;
    }

    // 1. Top pane header: subtle Split button when unsplit
    if (topStrip && !currentConvState.split) {
      if (!topActionBtnHost || topActionBtnHost.parentNode !== topStrip) {
        try { topActionBtnHost?.remove?.(); } catch {}
        const wrap = D.createElement('div');
        wrap.className = 'ag-ss-hdr-actions';
        wrap.setAttribute('data-ag-owned', '1');
        wrap.appendChild(makeHeaderBtn('split', 'Split sidebar vertically', () => activateSplit({ position: 'bottom' })));
        topStrip.appendChild(wrap);
        topActionBtnHost = wrap;
      }
    } else if (topActionBtnHost) {
      try { topActionBtnHost.remove(); } catch {}
      topActionBtnHost = null;
    }

    // 2. Bottom pane header: Swap + Close Split (closes bottom pane and its tabs)
    if (bottomStrip && currentConvState.split) {
      if (!bottomActionBtnHost || bottomActionBtnHost.parentNode !== bottomStrip) {
        try { bottomActionBtnHost?.remove?.(); } catch {}
        const wrap = D.createElement('div');
        wrap.className = 'ag-ss-hdr-actions';
        wrap.setAttribute('data-ag-owned', '1');
        wrap.appendChild(makeHeaderBtn('swap', 'Swap top and bottom panes', () => swap()));
        wrap.appendChild(makeHeaderBtn('close', 'Close bottom pane and its tabs', () => unsplit()));
        bottomStrip.appendChild(wrap);
        bottomActionBtnHost = wrap;
      }
    } else if (bottomActionBtnHost) {
      try { bottomActionBtnHost.remove(); } catch {}
      bottomActionBtnHost = null;
    }
  };

  // ── Layout Engine (Direct Non-Inherited flex-basis on Top Pane, Zero Subtree Recalc!) ──
  const setTopPaneFlexBasis = (topPane, basis) => {
    if (!topPane?.style) return;
    if (typeof topPane.style.setProperty === 'function') {
      topPane.style.setProperty('flex-basis', basis, 'important');
    } else {
      topPane.style.flexBasis = basis;
    }
  };

  const clearTopPaneFlexBasis = (topPane) => {
    if (!topPane?.style) return;
    if (typeof topPane.style.removeProperty === 'function') {
      topPane.style.removeProperty('flex-basis');
    } else {
      topPane.style.flexBasis = '';
    }
  };

  const applyRatioToContainer = (ratio, pixelHeight = 0) => {
    const container = activeSplitContainerEl;
    if (!container) return;
    const topPane = cachedTopPaneEl && cachedTopPaneEl.parentNode === container
      ? cachedTopPaneEl
      : container.firstElementChild;
    if (!topPane?.style) return;
    cachedTopPaneEl = topPane;

    const r = clampRatio(ratio, pixelHeight);
    // During live sash drag: quantize to integer pixels -> skip redundant layouts on sub-pixel moves!
    if (sashDrag && pixelHeight > SASH_HIT_H) {
      const topPx = Math.max(MIN_PANE_PX, Math.round(r * (pixelHeight - SASH_HIT_H)));
      if (topPx === lastAppliedTopPx) return;
      lastAppliedTopPx = topPx;
      lastSashRatio = r;
      const basis = `${topPx}px`;
      lastAppliedTopFlexBasis = basis;
      setTopPaneFlexBasis(topPane, basis);
      return;
    }

    lastAppliedTopPx = -1;
    const basis = `calc(${(r * 100).toFixed(3)}% - ${(r * SASH_HIT_H).toFixed(2)}px)`;
    if (r === lastSashRatio && lastAppliedTopFlexBasis === basis && topPane.style.getPropertyValue?.('flex-basis')) {
      return;
    }
    lastSashRatio = r;
    lastAppliedTopFlexBasis = basis;
    setTopPaneFlexBasis(topPane, basis);
  };

  const schedulePostCommitResize = () => {
    if (postCommitResizeTimer) {
      try { clearTimeout(postCommitResizeTimer); } catch {}
    }
    postCommitResizeTimer = setTimeout(() => {
      postCommitResizeTimer = 0;
      try {
        const W = winOf();
        if (W && typeof W.dispatchEvent === 'function' && typeof W.Event === 'function') {
          W.dispatchEvent(new W.Event('resize'));
        }
      } catch {}
    }, 32);
  };

  const animatePaneOpen = () => {
    if (isMotionOff()) return;
    requestAnimationFrame(() => {
      const bot = cachedBottomPaneEl && cachedBottomPaneEl.isConnected !== false
        ? cachedBottomPaneEl
        : activeSplitContainerEl?.querySelector?.('[data-ag-ss-pane="bottom"]');
      if (!bot) return;
      const me = getMotionEngine();
      if (me && typeof me.spring === 'function') {
        me.spring(
          bot,
          [
            { opacity: 0, transform: 'translate3d(0, 14px, 0) scale(0.985)' },
            { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
          ],
          { preset: 'snappy', slot: 'aux-split-open' }
        );
      }
    });
  };

  const updateScopedResizeObserver = (container) => {
    if (typeof ResizeObserver !== 'function') return;
    if (!bodyResizeObserver) {
      bodyResizeObserver = new ResizeObserver((entries) => {
        if (destroyed || !enabled || !currentConvState.split || sashDrag) return;
        const entryH = entries?.[0]?.contentRect?.height;
        const h = Number.isFinite(entryH) && entryH > 0
          ? entryH
          : (activeSplitContainerEl?.getBoundingClientRect?.()?.height || 0);
        if (h > SASH_HIT_H) {
          const clamped = clampRatio(currentConvState.ratio, h);
          if (clamped !== currentConvState.ratio) {
            currentConvState.ratio = clamped;
            applyRatioToContainer(clamped);
          }
        }
      });
    }
    const next = container ? [container] : [];
    if (next.length !== observedResizeEls.length || next[0] !== observedResizeEls[0]) {
      try { bodyResizeObserver.disconnect(); } catch {}
      observedResizeEls = next;
      if (next[0]) {
        try { bodyResizeObserver.observe(next[0]); } catch {}
      }
    }
  };

  const layoutNow = () => {
    layoutRafId = 0;
    if (destroyed || !enabled) return false;
    const t0 = perfStart();

    const ctx = getAuxContainerEl();
    if (!ctx?.container) {
      activeSplitContainerEl = null;
      cachedTopPaneEl = null;
      cachedBottomPaneEl = null;
      setHtmlAttr('data-ag-ss-active', null);
      return false;
    }

    // Ensure fiber bridge is patched once the right sidebar appears
    if (!hostBridge || !hostBridge.gzeFiber?.type?.__agPrismWrapped) {
      patchGzeFiber();
    }

    const container = ctx.container;
    activeSplitContainerEl = container;
    const { topPane, bottomPane } = resolvePaneElements(container);

    const isSplit = Boolean(currentConvState.split);
    setAttrIfChanged(container, 'data-ag-ss-split', isSplit ? '1' : '0');
    setAttrIfChanged(container, 'data-ag-ss-focused', currentConvState.focusedPane);
    setHtmlAttr('data-ag-ss-active', isSplit ? '1' : null);

    // Stamp top pane marker on first child (Pane 1)
    if (topPane) {
      setAttrIfChanged(topPane, 'data-ag-ss-pane', 'top');
    }

    if (isSplit) {
      applyRatioToContainer(
        sashDrag ? sashDrag.currentRatio : currentConvState.ratio,
        sashDrag ? sashDrag.height : 0
      );
    } else if (lastSashRatio !== -1 || lastAppliedTopFlexBasis) {
      lastSashRatio = -1;
      lastAppliedTopFlexBasis = '';
      lastAppliedTopPx = -1;
      clearTopPaneFlexBasis(topPane);
    }

    syncHeaderActionClusters(container, topPane, bottomPane);
    updateScopedResizeObserver(isSplit ? container : null);
    recordSpan('auxSplit.layout', t0);
    return isSplit;
  };

  const scheduleLayout = (immediate = false) => {
    if (destroyed) return;
    if (immediate) {
      if (layoutRafId) {
        try {
          if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(layoutRafId);
          else clearTimeout(layoutRafId);
        } catch {}
        layoutRafId = 0;
      }
      layoutNow();
      return;
    }
    if (layoutRafId) return;
    if (typeof requestAnimationFrame === 'function') {
      layoutRafId = requestAnimationFrame(() => layoutNow());
    } else {
      layoutRafId = setTimeout(() => layoutNow(), 16);
    }
  };

  // ── Owned Overlay Primitives (Drag Shield, Glassmorphic Drop Preview, GPU Ghost) ──
  const ensureDragShield = () => {
    const D = docOf();
    if (!D?.body) return null;
    if (shieldEl && shieldEl.isConnected !== false) return shieldEl;
    const existing = D.getElementById?.(SHIELD_ID);
    if (existing) { shieldEl = existing; return shieldEl; }
    const el = D.createElement('div');
    el.id = SHIELD_ID;
    el.className = 'ag-ss-shield';
    el.hidden = true;
    el.setAttribute('data-ag-owned', '1');
    el.setAttribute('data-browser-occluder', 'true');
    el.setAttribute('aria-hidden', 'true');
    D.body.appendChild(el);
    shieldEl = el;
    return shieldEl;
  };

  const setDragShieldVisible = (visible, cursor = '') => {
    const el = visible ? ensureDragShield() : shieldEl;
    if (!el) return;
    el.hidden = !visible;
    if (visible && cursor) el.style.cursor = cursor;
    else if (!visible) el.style.cursor = '';
  };

  const ensureDropOverlay = () => {
    const D = docOf();
    if (!D?.body) return null;
    if (dropEl && dropEl.isConnected !== false) return dropEl;
    const existing = D.getElementById?.(DROP_ID);
    if (existing) {
      dropEl = existing;
      dropZoneEl = existing.querySelector?.('.ag-ss-drop-zone') || null;
      dropBadgeEl = existing.querySelector?.('.ag-ss-drop-badge') || null;
      dropIconEl = existing.querySelector?.('.ag-ss-drop-icon') || null;
      dropTextEl = existing.querySelector?.('.ag-ss-drop-text') || null;
      return dropEl;
    }
    const overlay = D.createElement('div');
    overlay.id = DROP_ID;
    overlay.className = 'ag-ss-drop';
    overlay.hidden = true;
    overlay.setAttribute('data-ag-owned', '1');
    overlay.setAttribute('data-browser-occluder', 'true');
    overlay.setAttribute('aria-hidden', 'true');

    const zone = D.createElement('div');
    zone.className = 'ag-ss-drop-zone';

    const badge = D.createElement('div');
    badge.className = 'ag-ss-drop-badge';
    const iconWrap = D.createElement('span');
    iconWrap.className = 'ag-ss-drop-icon';
    const textSpan = D.createElement('span');
    textSpan.className = 'ag-ss-drop-text';
    badge.appendChild(iconWrap);
    badge.appendChild(textSpan);
    zone.appendChild(badge);
    overlay.appendChild(zone);

    D.body.appendChild(overlay);
    dropEl = overlay;
    dropZoneEl = zone;
    dropBadgeEl = badge;
    dropIconEl = iconWrap;
    dropTextEl = textSpan;
    return dropEl;
  };

  let lastDropKey = '';
  const updateDropPreview = (rect, kind, label) => {
    const overlay = ensureDropOverlay();
    if (!overlay || !dropZoneEl) return;
    if (!rect || rect.width < 16 || rect.height < 16) {
      hideDropPreview();
      return;
    }
    const tx = Math.round(rect.left);
    const ty = Math.round(rect.top);
    const w = Math.max(24, Math.round(rect.width));
    const h = Math.max(24, Math.round(rect.height));
    const geomKey = `${tx},${ty},${w},${h},${kind}`;
    const wasHidden = overlay.hidden;

    if (wasHidden || geomKey !== lastDropGeomKey) {
      lastDropGeomKey = geomKey;
      if (wasHidden) {
        // Snap into place on initial reveal so drop zone never flies in from (0, 0)
        dropZoneEl.style.transition = 'none';
      }
      if (w !== lastDropW) {
        lastDropW = w;
        dropZoneEl.style.width = `${w}px`;
      }
      if (h !== lastDropH) {
        lastDropH = h;
        dropZoneEl.style.height = `${h}px`;
      }
      dropZoneEl.style.transform = `translate3d(${tx}px, ${ty}px, 0)`;
      if (kind !== lastDropZoneAttr) {
        lastDropZoneAttr = kind;
        overlay.setAttribute('data-zone', kind);
      }
      if (wasHidden) {
        overlay.hidden = false;
        // Re-enable smooth zone-to-zone transition after initial paint
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => { if (dropZoneEl) dropZoneEl.style.transition = ''; });
        } else {
          dropZoneEl.style.transition = '';
        }
      }
    }

    const nextKey = `${kind}|${label}`;
    if (nextKey !== lastDropKey) {
      lastDropKey = nextKey;
      if (dropIconEl) {
        dropIconEl.textContent = '';
        const iconKind = kind === 'top' ? 'dock-top' : kind === 'bottom' ? 'dock-bottom' : 'dock-strip';
        const svg = makeSvgIcon(iconKind, 14);
        if (svg) dropIconEl.appendChild(svg);
      }
      if (dropTextEl) dropTextEl.textContent = label;
    }
  };

  const hideDropPreview = () => {
    if (!dropEl || dropEl.hidden) {
      lastDropKey = '';
      lastDropGeomKey = '';
      lastDropZoneAttr = '';
      return;
    }
    lastDropKey = '';
    lastDropGeomKey = '';
    lastDropZoneAttr = '';
    dropEl.hidden = true;
    dropEl.removeAttribute('data-zone');
  };

  const mountTabGhost = (tabEl, label, rect) => {
    const D = docOf();
    if (!D?.body) return null;
    if (ghostEl) {
      try { ghostEl.remove(); } catch {}
      ghostEl = null;
    }
    const ghost = D.createElement('div');
    ghost.id = GHOST_ID;
    ghost.className = 'ag-ss-ghost';
    ghost.setAttribute('data-ag-owned', '1');
    ghost.setAttribute('data-browser-occluder', 'true');
    ghost.setAttribute('aria-hidden', 'true');

    // Clone tab's SVG icon cleanly if present
    const origSvg = tabEl?.querySelector?.('svg');
    if (origSvg && typeof origSvg.cloneNode === 'function') {
      const iconWrap = D.createElement('span');
      iconWrap.className = 'ag-ss-ghost-icon';
      iconWrap.appendChild(origSvg.cloneNode(true));
      ghost.appendChild(iconWrap);
    }
    const text = D.createElement('span');
    text.className = 'ag-ss-ghost-label';
    text.textContent = label || 'Tab';
    ghost.appendChild(text);

    ghost.style.width = `${Math.min(220, Math.max(88, Math.round(rect.width)))}px`;
    ghost.style.height = `${Math.max(26, Math.round(rect.height))}px`;
    const initTf = `translate3d(${Math.round(rect.left)}px, ${Math.round(rect.top)}px, 0) scale(1)`;
    ghost.style.transform = initTf;
    lastGhostTransform = initTf;
    D.body.appendChild(ghost);
    ghostEl = ghost;

    // Snappy lift-off micro-spring
    if (!isMotionOff()) {
      const me = getMotionEngine();
      if (me && typeof me.spring === 'function') {
        me.spring(
          ghost,
          [
            { opacity: 0.72 },
            { opacity: 0.96 },
          ],
          { preset: 'micro', durationMs: 120, slot: 'ghost-lift' }
        );
      }
    }
    return ghost;
  };

  const removeTabGhost = (animateToRect = null) => {
    const g = ghostEl;
    ghostEl = null;
    lastGhostTransform = '';
    if (!g) return;
    if (animateToRect && !isMotionOff() && typeof g.animate === 'function') {
      const curTransform = g.style.transform || '';
      const destTransform = `translate3d(${Math.round(animateToRect.left)}px, ${Math.round(animateToRect.top)}px, 0) scale(0.96)`;
      const me = getMotionEngine();
      const handle = me && typeof me.spring === 'function'
        ? me.spring(g, [{ transform: curTransform, opacity: 0.96 }, { transform: destTransform, opacity: 0 }], { preset: 'snappy', durationMs: 165, slot: 'ghost-settle' })
        : null;
      if (handle?.finished) {
        handle.finished.finally(() => { try { g.remove(); } catch {} });
        return;
      }
    }
    try { g.remove(); } catch {}
  };

  // ── FLIP Sibling Tab Parting Helper (Diffed — Zero Redundant Writes!) ─────
  const shiftedSiblingMap = new Map();
  const clearSiblingShifts = () => {
    lastPartingKey = '';
    if (shiftedSiblingMap.size === 0) return;
    for (const el of shiftedSiblingMap.keys()) {
      try {
        el.style.transform = '';
        el.removeAttribute('data-ag-ss-shift');
      } catch {}
    }
    shiftedSiblingMap.clear();
  };

  const applySiblingParting = (stripSnapshot, dragTabId, dragWidth, insertIndex, isSameStrip) => {
    if (!stripSnapshot || insertIndex < 0) {
      clearSiblingShifts();
      return;
    }
    const nextKey = `${stripSnapshot.paneId}|${insertIndex}|${isSameStrip ? 1 : 0}`;
    if (nextKey === lastPartingKey) return;
    lastPartingKey = nextKey;

    const shiftPx = Math.min(180, Math.max(48, Math.round(dragWidth || 96)));
    const tabs = stripSnapshot.tabs;
    let srcIdx = -1;
    if (isSameStrip) {
      for (let i = 0; i < tabs.length; i += 1) {
        if (tabs[i].id === dragTabId) { srcIdx = i; break; }
      }
    }

    const nextShifted = new Map();
    for (let i = 0; i < tabs.length; i += 1) {
      const item = tabs[i];
      if (!item.el || item.id === dragTabId) continue;
      let dx = 0;
      if (isSameStrip && srcIdx !== -1) {
        if (srcIdx < insertIndex && i > srcIdx && i <= insertIndex) dx = -shiftPx;
        else if (srcIdx > insertIndex && i >= insertIndex && i < srcIdx) dx = shiftPx;
      } else if (!isSameStrip) {
        if (i >= insertIndex) dx = Math.round(shiftPx * 0.55);
      }
      if (dx !== 0) nextShifted.set(item.el, dx);
    }

    // Remove shifts only from elements no longer shifted
    for (const el of shiftedSiblingMap.keys()) {
      if (!nextShifted.has(el)) {
        try {
          el.style.transform = '';
          el.removeAttribute('data-ag-ss-shift');
        } catch {}
        shiftedSiblingMap.delete(el);
      }
    }
    // Apply only to elements whose dx changed
    for (const [el, dx] of nextShifted) {
      if (shiftedSiblingMap.get(el) !== dx) {
        el.setAttribute('data-ag-ss-shift', '1');
        el.style.transform = `translate3d(${dx}px, 0, 0)`;
        shiftedSiblingMap.set(el, dx);
      }
    }
  };

  // ── Sash Resize Handler (Capture + PointerCapture, 1:1 Tracking, Magnetic Detents) ──
  const startSashDrag = (ev, sashEl = null) => {
    if (sashDrag) return;
    if (ev.button !== undefined && ev.button !== 0) return;
    const container = activeSplitContainerEl && activeSplitContainerEl.isConnected !== false
      ? activeSplitContainerEl
      : getAuxContainerEl()?.container;
    if (!container || !currentConvState.split) return;
    activeSplitContainerEl = container;
    const rect = container.getBoundingClientRect?.();
    if (!rect || rect.height <= SASH_HIT_H + 80) return;

    ev.preventDefault?.();
    ev.stopPropagation?.();

    const targetSash = sashEl || ev.currentTarget || (ev.target?.id === SASH_ID ? ev.target : ev.target?.parentElement?.id === SASH_ID ? ev.target.parentElement : null);
    let grabOffsetY = 0;
    try {
      const sr = targetSash?.getBoundingClientRect?.();
      if (sr && sr.height > 0 && Number.isFinite(ev.clientY)) {
        const delta = ev.clientY - (sr.top + sr.height / 2);
        if (Math.abs(delta) <= 18) grabOffsetY = delta;
      }
    } catch {}

    const pointerId = typeof ev.pointerId === 'number' ? ev.pointerId : null;
    if (pointerId !== null) {
      try { targetSash?.setPointerCapture?.(pointerId); } catch {}
    }

    sashDrag = {
      top: rect.top,
      height: rect.height,
      grabOffsetY,
      sashEl: targetSash || null,
      pointerId,
      startRatio: clampRatio(currentConvState.ratio, rect.height),
      currentRatio: clampRatio(currentConvState.ratio, rect.height),
      pendingY: ev.clientY,
      altKey: Boolean(ev.altKey),
      dirty: false,
    };
    bindDragListeners();
    setHtmlAttr('data-ag-ss-dragging', '1');
    setHtmlAttr('data-ag-cs-resizing', '1');
    setDragShieldVisible(true, 'row-resize');
  };

  const onSashPointerDown = (ev) => {
    startSashDrag(ev, ev.currentTarget || null);
  };

  const onSashKeyDown = (ev) => {
    if (!currentConvState.split) return;
    const step = ev.shiftKey ? 0.01 : 0.05;
    if (ev.key === 'ArrowUp') {
      ev.preventDefault?.();
      setRatio(currentConvState.ratio - step);
    } else if (ev.key === 'ArrowDown') {
      ev.preventDefault?.();
      setRatio(currentConvState.ratio + step);
    } else if (ev.key === 'Home' || ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault?.();
      setRatio(DEFAULT_RATIO);
    }
  };

  const flushSashFrame = () => {
    sashRafId = 0;
    if (!sashDrag || !sashDrag.dirty) return;
    const t0 = perfStart();
    sashDrag.dirty = false;
    const innerH = Math.max(1, sashDrag.height - SASH_HIT_H);
    const effectiveY = sashDrag.pendingY - sashDrag.grabOffsetY;
    const rawRatio = (effectiveY - sashDrag.top - SASH_HIT_H / 2) / innerH;
    const nextRatio = applyMagneticDetent(rawRatio, sashDrag.height, sashDrag.altKey);
    if (nextRatio !== sashDrag.currentRatio) {
      sashDrag.currentRatio = nextRatio;
      applyRatioToContainer(nextRatio, sashDrag.height);
    }
    recordSpan('auxSplit.sashFrame', t0);
  };

  const finishSashDrag = (commit) => {
    if (!sashDrag) return;
    if (sashRafId) {
      try { cancelAnimationFrame(sashRafId); } catch {}
      sashRafId = 0;
    }
    // Flush any pending final pointer position before committing so quick drags never snap back!
    if (commit && sashDrag.dirty) {
      flushSashFrame();
    }
    const drag = sashDrag;
    const nextRatio = commit ? drag.currentRatio : drag.startRatio;
    const dragHeight = drag.height;
    sashDrag = null;
    if (drag.pointerId !== null) {
      try { drag.sashEl?.releasePointerCapture?.(drag.pointerId); } catch {}
    }
    if (!tabDrag) unbindDragListeners();
    setDragShieldVisible(false);
    setHtmlAttr('data-ag-ss-dragging', null);
    setHtmlAttr('data-ag-cs-resizing', null);
    currentConvState.ratio = clampRatio(nextRatio, dragHeight);
    if (commit) currentConvState.hasCustomRatio = true;
    saveCurrentConvState();
    applyRatioToContainer(currentConvState.ratio);
    schedulePostCommitResize();
  };

  // ── Unified Tab Drag State Machine (Snapshot-Once, Zero-Reflow Hit-Test) ──
  const snapshotDragGeometry = (container) => {
    const containerRect = container.getBoundingClientRect();
    const panes = [];
    const { topPane, bottomPane } = resolvePaneElements(container);
    const paneList = currentConvState.split
      ? [{ pid: 'top', el: topPane }, { pid: 'bottom', el: bottomPane }]
      : [{ pid: 'top', el: topPane }];

    for (let p = 0; p < paneList.length; p += 1) {
      const { pid, el: paneEl } = paneList[p];
      if (!paneEl) continue;
      const paneRect = paneEl.getBoundingClientRect();
      const stripEl = paneEl.querySelector?.('[data-side-panel-strip="true"]') || null;
      const scrollerEl = paneEl.querySelector?.('[data-testid="side-panel-tab-strip-scroller"]') || null;
      const stripRect = stripEl ? stripEl.getBoundingClientRect() : { left: paneRect.left, right: paneRect.right, top: paneRect.top, bottom: paneRect.top + 40, width: paneRect.width, height: 40 };
      const tabEls = scrollerEl ? scrollerEl.querySelectorAll('.agy-aux-tab') : [];
      const tabs = [];
      for (let i = 0; i < tabEls.length; i += 1) {
        const el = tabEls[i];
        if (!el || isOwnNode(el)) continue;
        const btn = el.querySelector?.('button[data-tab-id]') || el.querySelector?.('button');
        const id = btn?.getAttribute?.('data-tab-id') || el.getAttribute?.('data-tab-id') || '';
        if (!id) continue;
        const r = el.getBoundingClientRect();
        tabs.push({ id, el, left: r.left, right: r.right, midX: r.left + r.width / 2, width: r.width, height: r.height });
      }
      panes.push({
        paneId: pid,
        paneRect: { left: paneRect.left, right: paneRect.right, top: paneRect.top, bottom: paneRect.bottom, width: paneRect.width, height: paneRect.height },
        stripRect: { left: stripRect.left, right: stripRect.right, top: stripRect.top, bottom: stripRect.bottom, width: stripRect.width, height: stripRect.height },
        bodyTop: stripRect.bottom,
        tabs,
      });
    }
    return {
      containerRect: { left: containerRect.left, right: containerRect.right, top: containerRect.top, bottom: containerRect.bottom, width: containerRect.width, height: containerRect.height },
      panes,
    };
  };

  const computeInsertIndex = (tabs, clientX, excludeTabId) => {
    let idx = 0;
    for (let i = 0; i < tabs.length; i += 1) {
      if (tabs[i].id === excludeTabId) continue;
      if (clientX > tabs[i].midX) idx += 1;
    }
    return idx;
  };

  const flushTabDragFrame = () => {
    dragRafId = 0;
    const d = tabDrag;
    if (!d || d.mode === 'pending' || d.mode === 'settling') return;
    const t0 = perfStart();

    const cx = d.curX;
    const cy = d.curY;
    const vx = cx - d.prevX;
    d.prevX = cx;
    d.smoothVx = d.smoothVx * 0.65 + vx * 0.35;
    const tilt = Math.max(-4, Math.min(4, d.smoothVx * 0.22));

    // Move GPU ghost smoothly (skip redundant style writes when unchanged)
    if (ghostEl) {
      const gx = Math.round(cx - d.grabOffsetX);
      const gy = Math.round(cy - d.grabOffsetY);
      const tf = `translate3d(${gx}px, ${gy}px, 0) scale(1.03) rotate(${tilt.toFixed(1)}deg)`;
      if (tf !== lastGhostTransform) {
        lastGhostTransform = tf;
        ghostEl.style.transform = tf;
      }
    }

    const geom = d.geom;
    const cr = geom.containerRect;
    const insideSidebarX = cx >= cr.left - 32 && cx <= cr.right + 32;
    const insideSidebarY = cy >= cr.top - 24 && cy <= cr.bottom + 24;

    if (!insideSidebarX || !insideSidebarY) {
      d.dropAction = null;
      clearSiblingShifts();
      hideDropPreview();
      recordSpan('auxSplit.dragFrame', t0);
      return;
    }

    // Check if hovering any pane's tab strip first (reorder or cross-pane move)
    let matchedStrip = null;
    for (let i = 0; i < geom.panes.length; i += 1) {
      const p = geom.panes[i];
      if (cy >= p.stripRect.top - 8 && cy <= p.stripRect.bottom + 10) {
        matchedStrip = p;
        break;
      }
    }

    if (matchedStrip) {
      const isSameStrip = matchedStrip.paneId === d.fromPane;
      const insertIdx = computeInsertIndex(matchedStrip.tabs, cx, isSameStrip ? d.tabId : '');
      applySiblingParting(matchedStrip, d.tabId, d.originRect.width, insertIdx, isSameStrip);
      if (isSameStrip) {
        d.mode = 'reorder';
        d.dropAction = { kind: 'reorder', paneId: matchedStrip.paneId, insertIndex: insertIdx };
        hideDropPreview();
      } else {
        d.mode = 'detach';
        d.dropAction = { kind: 'move-strip', targetPane: matchedStrip.paneId, insertIndex: insertIdx };
        const sr = matchedStrip.stripRect;
        updateDropPreview(
          { left: sr.left + 4, top: sr.top + 3, width: sr.width - 8, height: Math.max(30, sr.height - 6) },
          'strip',
          `Move to ${matchedStrip.paneId} bar · ${d.label}`
        );
      }
      recordSpan('auxSplit.dragFrame', t0);
      return;
    }

    clearSiblingShifts();
    d.mode = 'detach';

    // Hovering sidebar body: vertical Top / Bottom docking zones
    const pad = 6;
    if (!currentConvState.split) {
      const topStripBottom = geom.panes[0]?.bodyTop || cr.top + 40;
      const bodyH = Math.max(40, cr.bottom - topStripBottom);
      const halfH = Math.round(bodyH / 2);
      const zone = cy < topStripBottom + halfH ? 'top' : 'bottom';
      const rect = zone === 'top'
        ? { left: cr.left + pad, top: topStripBottom + pad, width: cr.width - pad * 2, height: halfH - pad * 1.5 }
        : { left: cr.left + pad, top: topStripBottom + halfH + pad * 0.5, width: cr.width - pad * 2, height: bodyH - halfH - pad * 1.5 };
      d.dropAction = { kind: 'split', position: zone };
      updateDropPreview(rect, zone, zone === 'top' ? `Split top · ${d.label}` : `Split bottom · ${d.label}`);
    } else {
      // Already split: dropping into the OTHER pane's body moves the tab there
      let targetPane = null;
      for (let i = 0; i < geom.panes.length; i += 1) {
        const p = geom.panes[i];
        if (cy >= p.paneRect.top && cy <= p.paneRect.bottom) {
          targetPane = p;
          break;
        }
      }
      if (targetPane && targetPane.paneId !== d.fromPane) {
        const pr = targetPane.paneRect;
        const top = targetPane.bodyTop;
        const rect = { left: pr.left + pad, top: top + pad, width: pr.width - pad * 2, height: Math.max(40, pr.bottom - top - pad * 2) };
        d.dropAction = { kind: 'move-pane', targetPane: targetPane.paneId };
        updateDropPreview(rect, targetPane.paneId, `Move to ${targetPane.paneId} pane · ${d.label}`);
      } else {
        d.dropAction = null;
        hideDropPreview();
      }
    }

    recordSpan('auxSplit.dragFrame', t0);
  };

  const enterActiveTabDrag = (d, ev) => {
    const container = activeSplitContainerEl || getAuxContainerEl()?.container;
    if (!container) {
      tabDrag = null;
      if (!sashDrag) unbindDragListeners();
      return;
    }
    // Lazily measure tab rect & label ONLY when pointer crosses drag threshold (0 reflow on normal clicks!)
    const rect = d.tabEl?.getBoundingClientRect?.() || { left: d.startX - 40, top: d.startY - 14, width: 110, height: 28 };
    d.originRect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    d.grabOffsetX = d.startX - rect.left;
    d.grabOffsetY = d.startY - rect.top;
    d.label = String(d.mainBtn?.getAttribute?.('title') || d.tabEl?.getAttribute?.('title') || d.tabEl?.textContent || d.tabId)
      .replace(/\s+/g, ' ')
      .trim();

    d.geom = snapshotDragGeometry(container);
    d.mode = Math.abs(ev.clientY - d.startY) >= DETACH_VERTICAL_PX ? 'detach' : 'reorder';
    d.curX = ev.clientX;
    d.curY = ev.clientY;
    d.prevX = ev.clientX;

    // Immediately mount full-viewport shield BEFORE pointer can cross into any iframe or WCV!
    setHtmlAttr('data-ag-ss-tab-dragging', '1');
    setDragShieldVisible(true, 'grabbing');
    try { d.tabEl.setAttribute('data-ag-ss-dragging-source', '1'); } catch {}
    mountTabGhost(d.tabEl, d.label, d.originRect);
    flushTabDragFrame();
  };

  const commitReorderInSamePane = (paneId, tabId, insertIndex) => {
    if (!hostBridge?.reduxStore || !currentPrimaryScope) return;
    const scope = paneId === 'bottom'
      ? buildBottomScope(currentConvState.convKey, currentPrimaryScope)
      : currentPrimaryScope;
    const st = hostBridge.reduxStore.getState?.()?.sidePanelV2;
    const slice = getPaneSlice(st, scope);
    if (!slice?.tabs?.length) return;
    const ids = slice.tabs.map((t) => t.id);
    if (!ids.includes(tabId)) return;
    const filtered = ids.filter((id) => id !== tabId);
    const targetIdx = Math.max(0, Math.min(filtered.length, insertIndex));
    filtered.splice(targetIdx, 0, tabId);
    dispatchInternal({
      type: 'sidePanelV2/reorderTabs',
      payload: { panelScope: scope, orderedTabIds: filtered },
    });
  };

  const finishTabDrag = (commit) => {
    const d = tabDrag;
    if (!d) return;
    tabDrag = null;
    if (!sashDrag) unbindDragListeners();
    if (dragRafId) {
      try { cancelAnimationFrame(dragRafId); } catch {}
      dragRafId = 0;
    }

    const wasActive = d.mode !== 'pending';
    if (!wasActive) return;

    try { d.tabEl?.removeAttribute?.('data-ag-ss-dragging-source'); } catch {}
    clearSiblingShifts();
    hideDropPreview();
    setDragShieldVisible(false);
    setHtmlAttr('data-ag-ss-tab-dragging', null);

    suppressNextClick = true;
    if (suppressClickTimer) { try { clearTimeout(suppressClickTimer); } catch {} }
    suppressClickTimer = setTimeout(() => { suppressNextClick = false; suppressClickTimer = 0; }, 220);

    if (!commit || !d.dropAction) {
      removeTabGhost(d.originRect);
      return;
    }

    removeTabGhost(null);
    const act = d.dropAction;
    if (act.kind === 'split') {
      activateSplit({ tabId: d.tabId, fromPane: d.fromPane, position: act.position });
    } else if (act.kind === 'move-strip') {
      moveTabBetweenPanes(d.tabId, d.fromPane, act.targetPane, act.insertIndex);
      focusPane(act.targetPane);
    } else if (act.kind === 'move-pane') {
      moveTabBetweenPanes(d.tabId, d.fromPane, act.targetPane);
      focusPane(act.targetPane);
    } else if (act.kind === 'reorder') {
      commitReorderInSamePane(act.paneId, d.tabId, act.insertIndex);
    }
  };

  // ── Global Event Listeners (Dynamic Drag Binding, O(1) Containment Fast-Paths) ──
  const classifyTargetPane = (target) => {
    if (!target) return 'other';
    if (cachedBottomPaneEl && cachedBottomPaneEl.isConnected !== false && cachedBottomPaneEl.contains?.(target)) {
      return 'bottom';
    }
    if (cachedTopPaneEl && cachedTopPaneEl.isConnected !== false && cachedTopPaneEl.contains?.(target)) {
      return 'top';
    }
    // Fallback only if container caches aren't populated yet
    const container = activeSplitContainerEl && activeSplitContainerEl.isConnected !== false
      ? activeSplitContainerEl
      : null;
    if (container && container.contains?.(target)) {
      const { topPane, bottomPane } = resolvePaneElements(container);
      if (bottomPane && bottomPane.contains?.(target)) return 'bottom';
      if (topPane && topPane.contains?.(target)) return 'top';
      return 'top';
    }
    if (!container && target.closest) {
      if (target.closest('[data-ag-ss-pane="bottom"]')) return 'bottom';
      if (target.closest('[data-ag-ss-pane="top"]')) return 'top';
    }
    return 'other';
  };

  const onPointerDown = (ev) => {
    if (!enabled || destroyed) return;
    const target = ev.target;
    if (!target) return;

    // Direct capture-phase sash grab (never blocked by React bubble delegation or sidecar overlays!)
    const hitSash = target.id === SASH_ID
      ? target
      : (target.parentElement?.id === SASH_ID ? target.parentElement : null);
    if (hitSash) {
      startSashDrag(ev, hitSash);
      return;
    }

    if (isOwnNode(target)) return;

    // Fast O(1) pane classification via cached Node.contains() (zero cascading .closest() walks!)
    const hitPane = classifyTargetPane(target);
    lastKeyTarget = null;
    if (hitPane === 'bottom') {
      lastGesturePane = 'bottom';
      lastBottomGestureAt = Date.now();
      if (currentConvState.split) focusPane('bottom');
    } else if (hitPane === 'top') {
      lastGesturePane = 'top';
      if (currentConvState.split) focusPane('top');
    } else if (lastGesturePane === 'bottom' && target.closest?.(PORTAL_OVERLAY_SEL)) {
      lastBottomGestureAt = Date.now();
      return;
    } else {
      lastGesturePane = 'other';
      return;
    }

    // O(1) strip fast-path: clicks in pane body (editor, terminal, review, sidecar) never touch .agy-aux-tab!
    const activeStrip = hitPane === 'bottom' ? cachedBottomStripEl : cachedTopStripEl;
    if (activeStrip && activeStrip.isConnected !== false && !activeStrip.contains?.(target)) {
      return;
    }

    // Handle middle-click close on bottom pane tabs
    if (ev.button === 1) {
      if (hitPane === 'bottom') {
        const tabEl = target.closest?.('.agy-aux-tab');
        if (tabEl) {
          const btn = tabEl.querySelector?.('button[data-tab-id]');
          const tabId = btn?.getAttribute?.('data-tab-id') || '';
          if (tabId) {
            ev.preventDefault?.();
            ev.stopPropagation?.();
            closeTabInBottomPane(tabId);
          }
        }
      }
      return;
    }

    if (ev.button !== undefined && ev.button !== 0) return;

    const tabEl = target.closest?.('.agy-aux-tab');
    if (!tabEl) return;
    const scroller = tabEl.closest?.('[data-testid="side-panel-tab-strip-scroller"]');
    if (!scroller) return;

    // Ignore close button inside tab wrapper (handled in click capture for bottom pane)
    const mainBtn = tabEl.querySelector?.('button[data-tab-id]') || tabEl.querySelector?.('button');
    const innerBtn = target.closest?.('button');
    if (innerBtn) {
      if (mainBtn && innerBtn !== mainBtn) return;
      const aria = String(innerBtn.getAttribute?.('aria-label') || '');
      if (/\bclose\b/i.test(aria)) return;
    }

    const tabId = mainBtn?.getAttribute?.('data-tab-id') || tabEl.getAttribute?.('data-tab-id') || '';
    if (!tabId) return;

    // Prevent Antigravity's native qte drag handler from spawning a duplicate drag overlay
    // while keeping normal click selection 100% intact (ZERO getBoundingClientRect / textContent here!).
    ev.stopPropagation?.();

    tabDrag = {
      mode: 'pending',
      tabId,
      fromPane: hitPane === 'bottom' ? 'bottom' : 'top',
      tabEl,
      mainBtn,
      label: '',
      startX: ev.clientX,
      startY: ev.clientY,
      curX: ev.clientX,
      curY: ev.clientY,
      prevX: ev.clientX,
      smoothVx: 0,
      grabOffsetX: 0,
      grabOffsetY: 0,
      originRect: null,
      geom: null,
      dropAction: null,
    };
    bindDragListeners();
  };

  const onPointerMove = (ev) => {
    if (sashDrag) {
      // Safety net: if mouse button was released outside window and pointerup was missed, commit cleanly
      if (ev.pointerType === 'mouse' && ev.buttons === 0) {
        finishSashDrag(true);
        return;
      }
      ev.preventDefault?.();
      sashDrag.pendingY = ev.clientY;
      sashDrag.altKey = Boolean(ev.altKey);
      sashDrag.dirty = true;
      if (!sashRafId) {
        sashRafId = typeof requestAnimationFrame === 'function'
          ? requestAnimationFrame(flushSashFrame)
          : setTimeout(flushSashFrame, 16);
      }
      return;
    }
    if (!tabDrag || !enabled || destroyed) return;

    if (tabDrag.mode === 'pending') {
      const dx = ev.clientX - tabDrag.startX;
      const dy = ev.clientY - tabDrag.startY;
      if (dx * dx + dy * dy < DRAG_THRESHOLD_PX * DRAG_THRESHOLD_PX) return;
      enterActiveTabDrag(tabDrag, ev);
      return;
    }

    ev.preventDefault?.();
    tabDrag.curX = ev.clientX;
    tabDrag.curY = ev.clientY;
    if (!dragRafId) {
      dragRafId = typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(flushTabDragFrame)
        : setTimeout(flushTabDragFrame, 16);
    }
  };

  const onPointerUp = (ev) => {
    if (sashDrag) {
      finishSashDrag(ev.type !== 'pointercancel');
      return;
    }
    if (tabDrag) {
      finishTabDrag(ev.type === 'pointerup');
    }
  };

  const onDragStart = (ev) => {
    if (!enabled || destroyed) return;
    if (tabDrag || ev.target?.closest?.('.agy-aux-tab')) {
      ev.preventDefault?.();
    }
  };

  const onDocClickCapture = (ev) => {
    if (!enabled || destroyed) return;
    const target = ev.target;
    if (suppressNextClick) {
      suppressNextClick = false;
      if (target?.closest?.('.agy-aux-tab')) {
        ev.preventDefault?.();
        ev.stopPropagation?.();
        ev.stopImmediatePropagation?.();
      }
      return;
    }

    if (!target || isOwnNode(target)) return;
    // O(1) bailout for 95%+ of clicks outside the right sidebar or inside pane bodies (not tab strips)!
    if (activeSplitContainerEl && activeSplitContainerEl.isConnected !== false) {
      if (!activeSplitContainerEl.contains?.(target)) return;
      const hasTopStrip = cachedTopStripEl && cachedTopStripEl.isConnected !== false;
      const hasBotStrip = cachedBottomStripEl && cachedBottomStripEl.isConnected !== false;
      if (hasTopStrip && (!currentConvState.split || hasBotStrip)) {
        if (!cachedTopStripEl.contains?.(target) && (!hasBotStrip || !cachedBottomStripEl.contains?.(target))) {
          return;
        }
      }
    }

    // Intercept Close ('x') button clicks on Bottom Pane tabs (host OGd targets Top Pane)
    // and on the LAST tab of Top Pane while split is active (promote Bottom -> Top instead of closing sidebar).
    const tabEl = target.closest?.('.agy-aux-tab');
    if (!tabEl) return;
    const innerBtn = target.closest?.('button');
    const mainBtn = tabEl.querySelector?.('button[data-tab-id]');
    const inBottom = cachedBottomPaneEl && cachedBottomPaneEl.isConnected !== false
      ? cachedBottomPaneEl.contains?.(tabEl)
      : Boolean(tabEl.closest?.('[data-ag-ss-pane="bottom"]'));

    if (mainBtn && (!innerBtn || innerBtn === mainBtn)) {
      // Record non-dragged tab click in MRU history
      const clickedId = mainBtn.getAttribute?.('data-tab-id') || '';
      if (clickedId) {
        recordTabVisit(inBottom ? 'bottom' : 'top', clickedId);
      }
      return;
    }
    if (!innerBtn || !mainBtn || innerBtn === mainBtn) return;
    const aria = String(innerBtn.getAttribute?.('aria-label') || '');
    const title = String(innerBtn.getAttribute?.('title') || '');
    const isCloseBtn = /\bclose\b/i.test(aria) || /\bclose\b/i.test(title) || Boolean(innerBtn.closest?.('.agy-hover-actions'));
    if (!isCloseBtn) return;
    const tabId = mainBtn.getAttribute?.('data-tab-id') || '';
    if (!tabId) return;

    if (inBottom) {
      ev.preventDefault?.();
      ev.stopPropagation?.();
      ev.stopImmediatePropagation?.();
      closeTabInBottomPane(tabId);
      return;
    }

    const inTop = cachedTopPaneEl && cachedTopPaneEl.isConnected !== false
      ? cachedTopPaneEl.contains?.(tabEl)
      : Boolean(target.closest?.('[data-ag-ss-pane="top"]'));
    if (currentConvState.split && inTop && getPaneTabCount('top') <= 1 && getPaneTabCount('bottom') > 0) {
      ev.preventDefault?.();
      ev.stopPropagation?.();
      ev.stopImmediatePropagation?.();
      if (isTerminalTabId(tabId)) {
        const ts = hostBridge?.realTerminalStore;
        const gKey = getTerminalKeyFromTabId(tabId);
        if (ts) {
          try {
            const toDispose = [];
            for (const entry of iterAllTerminals(ts)) {
              const proc = entry?.proc;
              if (proc && (resolveTerminalGroupKey(ts, proc) === gKey || proc.terminalId === gKey)) {
                toDispose.push(proc);
              }
            }
            for (let i = 0; i < toDispose.length; i += 1) {
              try { ts.detach?.(toDispose[i].terminalId); } catch {}
              try { toDispose[i].dispose?.(); } catch {}
            }
          } catch {}
          fireTerminalListsChanged(ts);
        }
      } else if (hostBridge?.reduxStore && currentPrimaryScope) {
        dispatchInternal({
          type: 'sidePanelV2/clearContent',
          payload: { panelScope: currentPrimaryScope, tabId, recordClosed: true },
        });
      }
      collapseSplit({ migrateTabs: true });
    }
  };

  const onKeyDown = (ev) => {
    if (ev.key === 'Escape') {
      if (sashDrag) finishSashDrag(false);
      else if (tabDrag) finishTabDrag(false);
    }
    if (!currentConvState.split) return;
    const target = ev.target;
    if (!target) return;

    // O(1) target-identity fast-path: continuous typing in the same input does ZERO DOM walks!
    if (target === lastKeyTarget) {
      if (lastKeyTargetPane === 'bottom' || (lastKeyTargetPane === 'portal' && lastGesturePane === 'bottom')) {
        const now = Date.now();
        if (now - lastBottomGestureAt > 400) lastBottomGestureAt = now;
      }
      return;
    }

    lastKeyTarget = target;
    const hitPane = classifyTargetPane(target);
    if (hitPane === 'bottom') {
      lastKeyTargetPane = 'bottom';
      lastGesturePane = 'bottom';
      lastBottomGestureAt = Date.now();
      focusPane('bottom');
    } else if (hitPane === 'top') {
      lastKeyTargetPane = 'top';
      lastGesturePane = 'top';
      focusPane('top');
    } else if (lastGesturePane === 'bottom' && target.closest?.(PORTAL_OVERLAY_SEL)) {
      lastKeyTargetPane = 'portal';
      lastBottomGestureAt = Date.now();
    } else {
      lastKeyTargetPane = 'other';
    }
  };

  const onWindowBlur = () => {
    if (sashDrag) finishSashDrag(false);
    if (tabDrag) finishTabDrag(false);
    // Detect focus entering a sidecar iframe in Top or Bottom pane
    if (currentConvState.split) {
      setTimeout(() => {
        try {
          const ae = docOf()?.activeElement;
          if (ae && ae.tagName === 'IFRAME') {
            // Fast containment check first (0 reflows for in-pane iframes; rect fallback only for portaled iframes)
            let isBottom = false;
            if (cachedBottomPaneEl && cachedBottomPaneEl.isConnected !== false && cachedBottomPaneEl.contains?.(ae)) {
              isBottom = true;
            } else if (!(cachedTopPaneEl && cachedTopPaneEl.isConnected !== false && cachedTopPaneEl.contains?.(ae))) {
              const r = ae.getBoundingClientRect?.();
              const botEl = cachedBottomPaneEl && cachedBottomPaneEl.isConnected !== false
                ? cachedBottomPaneEl
                : activeSplitContainerEl?.querySelector?.('[data-ag-ss-pane="bottom"]');
              const bot = botEl?.getBoundingClientRect?.();
              isBottom = Boolean(r && bot && r.top >= bot.top - 4);
            }
            if (isBottom) {
              lastGesturePane = 'bottom';
              lastBottomGestureAt = Date.now();
              focusPane('bottom');
            } else {
              lastGesturePane = 'top';
              focusPane('top');
            }
          }
        } catch {}
      }, 0);
    }
  };

  const bindDragListeners = () => {
    if (dragListenersBound) return;
    const D = docOf();
    if (!D || typeof D.addEventListener !== 'function') return;
    D.addEventListener('pointermove', onPointerMove, true);
    D.addEventListener('pointerup', onPointerUp, true);
    D.addEventListener('pointercancel', onPointerUp, true);
    D.addEventListener('dragstart', onDragStart, true);
    dragListenersBound = true;
  };

  const unbindDragListeners = () => {
    if (!dragListenersBound) return;
    const D = docOf();
    if (D && typeof D.removeEventListener === 'function') {
      D.removeEventListener('pointermove', onPointerMove, true);
      D.removeEventListener('pointerup', onPointerUp, true);
      D.removeEventListener('pointercancel', onPointerUp, true);
      D.removeEventListener('dragstart', onDragStart, true);
    }
    dragListenersBound = false;
  };

  const bindListeners = () => {
    if (listenersBound) return;
    const D = docOf();
    const W = winOf();
    if (!D || typeof D.addEventListener !== 'function') return;
    D.addEventListener('pointerdown', onPointerDown, true);
    D.addEventListener('click', onDocClickCapture, true);
    D.addEventListener('keydown', onKeyDown, true);
    if (W && typeof W.addEventListener === 'function') {
      W.addEventListener('blur', onWindowBlur);
      W.addEventListener('pagehide', flushDeferredPersist);
      W.addEventListener('beforeunload', flushDeferredPersist);
    }
    listenersBound = true;
  };

  const unbindListeners = () => {
    unbindDragListeners();
    if (!listenersBound) return;
    const D = docOf();
    const W = winOf();
    if (D && typeof D.removeEventListener === 'function') {
      D.removeEventListener('pointerdown', onPointerDown, true);
      D.removeEventListener('click', onDocClickCapture, true);
      D.removeEventListener('keydown', onKeyDown, true);
    }
    if (W && typeof W.removeEventListener === 'function') {
      W.removeEventListener('blur', onWindowBlur);
      W.removeEventListener('pagehide', flushDeferredPersist);
      W.removeEventListener('beforeunload', flushDeferredPersist);
    }
    listenersBound = false;
  };

  // ── Shallow Scoped Observer on aux-pane-split ONLY (Zero document.body!) ──
  const attachAuxSplitObserver = () => {
    if (auxSplitObserver || typeof MutationObserver !== 'function') return;
    const roots = getAuxPaneRoot();
    if (!roots?.split) {
      if (!retryMountTimer && !destroyed && enabled) {
        retryMountTimer = setTimeout(() => {
          retryMountTimer = 0;
          if (!destroyed && enabled) {
            attachAuxSplitObserver();
            scheduleLayout();
          }
        }, 400);
      }
      return;
    }
    // Observe ONLY direct childList of aux-pane-split (subtree: false -> near-zero cost!)
    auxSplitObserver = new MutationObserver(() => {
      if (destroyed || !enabled) return;
      scheduleLayout();
    });
    try {
      auxSplitObserver.observe(roots.split, { childList: true, subtree: false });
    } catch {}
  };

  const teardownObservers = () => {
    if (retryMountTimer) { try { clearTimeout(retryMountTimer); } catch {} retryMountTimer = 0; }
    try { auxSplitObserver?.disconnect?.(); } catch {}
    auxSplitObserver = null;
    try { bodyResizeObserver?.disconnect?.(); } catch {}
    bodyResizeObserver = null;
    observedResizeEls = [];
  };

  // ── Lifecycle: sync / teardown / destroy ──────────────────────────────────
  const teardown = ({ migrateTabs = true } = {}) => {
    flushDeferredPersist();
    if (layoutRafId) {
      try {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(layoutRafId);
        else clearTimeout(layoutRafId);
      } catch {}
      layoutRafId = 0;
    }
    if (dragRafId) { try { cancelAnimationFrame(dragRafId); } catch {} dragRafId = 0; }
    if (sashRafId) { try { cancelAnimationFrame(sashRafId); } catch {} sashRafId = 0; }
    if (postCommitResizeTimer) { try { clearTimeout(postCommitResizeTimer); } catch {} postCommitResizeTimer = 0; }
    if (suppressClickTimer) { try { clearTimeout(suppressClickTimer); } catch {} suppressClickTimer = 0; }
    if (deferredPersistTimer) { try { clearTimeout(deferredPersistTimer); } catch {} deferredPersistTimer = 0; }

    tabDrag = null;
    sashDrag = null;
    suppressNextClick = false;
    clearSiblingShifts();
    hideDropPreview();
    removeTabGhost(null);
    setDragShieldVisible(false);

    if (migrateTabs && currentConvState.split) {
      migrateBottomTabsToTop();
    }

    unhookTerminalStore();
    unpatchGzeFiber();
    teardownObservers();
    unbindListeners();

    if (activeSplitContainerEl) {
      try {
        activeSplitContainerEl.removeAttribute('data-ag-ss-split');
        activeSplitContainerEl.removeAttribute('data-ag-ss-focused');
        activeSplitContainerEl.style?.removeProperty?.('--ag-ss-ratio');
        activeSplitContainerEl.style?.removeProperty?.('--ag-ss-top-pct');
        activeSplitContainerEl.style?.removeProperty?.('--ag-ss-bot-pct');
        const topEl = activeSplitContainerEl.firstElementChild;
        clearTopPaneFlexBasis(topEl);
        topEl?.removeAttribute?.('data-ag-ss-pane');
      } catch {}
      activeSplitContainerEl = null;
    }

    for (const node of [shieldEl, dropEl, ghostEl, topActionBtnHost, bottomActionBtnHost]) {
      try { node?.remove?.(); } catch {}
    }
    shieldEl = null;
    dropEl = null;
    dropZoneEl = null;
    dropBadgeEl = null;
    dropIconEl = null;
    dropTextEl = null;
    ghostEl = null;
    topActionBtnHost = null;
    bottomActionBtnHost = null;
    cachedAuxSplitEl = null;
    cachedContainerEl = null;
    cachedTopPaneEl = null;
    cachedBottomPaneEl = null;
    cachedTopStripEl = null;
    cachedBottomStripEl = null;
    cachedPane2RouterProxy = null;
    cachedPane2RouterSource = null;
    cachedPane2RouterScopeKey = '';
    cachedPane2WsProxy = null;
    cachedPane2WsSource = null;
    cachedPane2WsCascadeId = '';
    cachedSashVNode = null;
    cachedSashElType = null;
    lastSashRatio = -1;
    lastAppliedTopFlexBasis = '';
    lastAppliedTopPx = -1;
    lastDropW = -1;
    lastDropH = -1;
    lastKeyTarget = null;
    lastKeyTargetPane = 'other';
    lastTopTabsRef = null;
    lastBotTabsRef = null;
    lastConvKey = '';

    setHtmlAttr('data-ag-ss-active', null);
    setHtmlAttr('data-ag-ss-dragging', null);
    setHtmlAttr('data-ag-ss-tab-dragging', null);
    setHtmlAttr('data-ag-cs-resizing', null);
    enabled = false;
  };

  const sync = (cfg) => {
    if (destroyed) return;
    const wantOn = !cfg || cfg.auxSplit !== 'off';
    if (!wantOn) {
      teardown({ migrateTabs: true });
      setHtmlAttr('data-ag-cs-aux-split', 'off');
      return;
    }
    if (!enabled) {
      enabled = true;
      activateConvState(buildConvKey(currentPrimaryScope));
      bindListeners();
      attachAuxSplitObserver();
    }
    setHtmlAttr('data-ag-cs-aux-split', 'on');
    patchGzeFiber();
    scheduleLayout();
  };

  const destroy = () => {
    destroyed = true;
    teardown({ migrateTabs: true });
    mruByConv.clear();
    bottomTerminalsByConv.clear();
    bottomScopeCache.clear();
    currentPrimaryScope = null;
    setHtmlAttr('data-ag-cs-aux-split', null);
  };

  const getState = () => ({
    active: Boolean(currentConvState.split),
    convKey: currentConvState.convKey,
    ratio: currentConvState.ratio,
    focusedPane: currentConvState.focusedPane,
    bottomTerminals: Array.from(bottomTerminalSet),
  });

  const getDebugState = () => ({
    enabled,
    destroyed,
    hostBridged: Boolean(hostBridge?.gzeFiber?.type?.__agPrismWrapped),
    controllerMounted: Boolean(activeController),
    hasRouterProxy: Boolean(cachedPane2RouterProxy),
    hasTerminalProxy: Boolean(cachedPane2TermProxy),
    state: getState(),
    draggingTab: Boolean(tabDrag && tabDrag.mode !== 'pending'),
    draggingSash: Boolean(sashDrag),
    hasShield: Boolean(shieldEl && !shieldEl.hidden),
    hasDrop: Boolean(dropEl && !dropEl.hidden),
    hasGhost: Boolean(ghostEl && ghostEl.isConnected !== false),
  });

  const api = {
    sync,
    destroy,
    split: activateSplit,
    unsplit,
    swap,
    setRatio,
    focusPane,
    moveTab: moveTabBetweenPanes,
    closeBottomTab: closeTabInBottomPane,
    getState,
    getDebugState,
    // Pure helpers exposed for unit tests
    _clampRatio: clampRatio,
    _applyMagneticDetent: applyMagneticDetent,
    _computeUsageMonitorLiveRatio: computeUsageMonitorLiveRatio,
    _isUsageMonitorTabId: isUsageMonitorTabId,
    _parseSidecarTabId: parseSidecarTabId,
    _normalizeSidecarUrl: normalizeSidecarUrl,
    _buildConvKey: buildConvKey,
    _buildBottomScope: buildBottomScope,
    _AuxSplitController: AuxSplitController,
  };

  G.__agPrismAuxSplit = api;
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : null);
