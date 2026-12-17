/* Licensed under GPL-3.0-only for antigravity-usage-monitor. */
// Obsidian Prism — Pinned Conversation Chrome Tabs (pinned-tabs.js)
// Mounts a Chrome-style pinned conversation tab strip directly above [class*="@container/titlebar"]
// and adds in-place star buttons on [data-testid="conversation-row-sidebar"] without mutating sidebar order.

(function (root) {
  'use strict';

  const G = root || (typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : null);
  if (!G) return;

  try { G.__agPrismPinnedTabs?.destroy?.(); } catch {}

  const STORAGE_KEY = 'ag-prism:pinned-tabs.v1';
  const BAR_ID = 'ag-prism-pinned-tabs';
  const MAX_TABS = 24;
  const DRAFT_TAB_ID = '__ag_pt_new_conversation__';
  const DRAFT_TAB_TITLE = 'New Conversation';
  const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
  const PATH_UUID_RE = /\/c\/([0-9a-f-]{36})/i;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const RUNNING_DOM_SEL =
    '[data-testid="input-cancel-button"], [data-testid="stop-button"], [data-testid="cancel-button"], [data-testid="agent-loading"], [data-testid="thinking-collapsible-trigger"][data-op-thought-state="streaming"]';
  const WAITING_DOM_SEL = '[data-testid="interaction-takeover-card"], [data-testid="side-question-panel"]';

  const STATUS_LABELS = {
    running: 'Running',
    waiting: 'Waiting for input',
    done: 'Completed',
    idle: 'Idle',
  };

  let enabled = false;
  let destroyed = false;
  let lastActiveId = '';
  let lastUrl = '';
  let dragFromId = '';
  let cachedStore = null;
  let cachedRouter = null;

  // In-memory tab storage cache (invalidated on writeTabs, storage event, sync, refresh, destroy)
  let cachedTabs = null;
  let cachedTabsScope = '';
  let cachedPinnedSet = new Set();

  // Cached DOM references & keyed tab registry for zero-teardown in-place reconciliation
  let cachedBar = null;
  let cachedTrackWrap = null;
  let cachedTrack = null;
  let cachedNewTabBtn = null;
  let cachedActions = null;
  let cachedPinCurrentBtn = null;
  let cachedTitlebar = null;
  let lastMarkedTitlebar = null;
  let cachedConvView = null;
  let cachedSidebarSplit = null;

  const tabNodeMap = new Map(); // id -> { el, dot, label, closeBtn, title, project, status, active }
  let lastRenderedOrderKey = '';
  let lastBarEmpty = null;
  let lastLeftInsetPx = null;
  let lastRightInsetPx = null;
  let lastFadeLeft = '';
  let lastFadeRight = '';
  let lastTrackOverflow = false;

  // Draft new-conversation tab & promotion state
  let draftTabOpen = false;
  let draftKnownIds = null;
  let wasOnNewConversationRoute = false;
  let lastExplicitConvNavAt = 0;

  // Optimistic active tab & hover preload tracking
  let pendingTargetId = '';
  let pendingFromId = '';
  let pendingTargetUntil = 0;
  let lastPreloadedId = '';
  let lastPreloadedAt = 0;

  // WeakMaps for O(1) sidebar row metadata lookups
  const rowIdCache = new WeakMap();
  const rowStarBtnCache = new WeakMap();

  // Split dirty flags to avoid redundant work across streaming, route swaps, and sidebar updates
  let dirtyBar = true;
  let dirtySidebar = true;
  let dirtyStatus = true;
  let dirtyLayout = true;
  let pendingScrollActive = false;

  let docObserver = null;
  let resizeObserver = null;
  let observedHostEl = null;
  let observedOverlayEl = null;
  let observedRightOverlayEl = null;
  let statusTimer = null;
  let syncRafId = 0;
  let syncTimeoutId = 0;
  let layoutRafId = 0;
  let settleTimerId = 0;
  let listenersBound = false;

  const runningSet = new Set();
  const unreadDoneSet = new Set();

  const docOf = () => G.document || (typeof document !== 'undefined' ? document : null);
  const locOf = () => G.location || (typeof location !== 'undefined' ? location : null);
  const lsOf = () => {
    try { return G.localStorage || (typeof localStorage !== 'undefined' ? localStorage : null); } catch { return null; }
  };
  const winOf = () => G.window || (typeof window !== 'undefined' ? window : G);
  const perfNow = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());
  const recordSpan = (name, startMs) => {
    try {
      const probe = G.__agPerfProbe;
      if (probe && typeof probe.recordSpan === 'function') {
        probe.recordSpan(name, Math.max(0, perfNow() - startMs));
      }
    } catch {}
  };

  const getScopeKey = () => {
    try {
      const host = String(locOf()?.host || '').trim();
      return host || 'local';
    } catch {
      return 'local';
    }
  };

  const getStoreKey = () => STORAGE_KEY;

  const invalidateTabCache = () => {
    cachedTabs = null;
    cachedTabsScope = '';
    cachedPinnedSet = new Set();
  };

  let cachedFiberKey = '';
  const findFiber = (el) => {
    if (!el || typeof el !== 'object') return null;
    try {
      if (cachedFiberKey && cachedFiberKey in el) return el[cachedFiberKey];
      const keys = Object.keys(el);
      for (let i = 0; i < keys.length; i += 1) {
        if (keys[i].startsWith('__reactFiber$')) {
          cachedFiberKey = keys[i];
          return el[keys[i]];
        }
      }
    } catch {}
    return null;
  };

  const getHostStore = () => {
    if (cachedStore && typeof cachedStore.getState === 'function') return cachedStore;
    const D = docOf();
    if (!D || typeof D.querySelectorAll !== 'function') return null;
    const anchors = D.querySelectorAll(
      '[data-testid="conversation-view"], [data-testid="agent-input-box"], [data-testid="conversation-row-sidebar"], [data-testid="sidebar-split"], [data-testid="home-greeting"]'
    );
    for (const el of anchors) {
      for (let f = findFiber(el), d = 0; f && d < 80; f = f.return, d += 1) {
        const p = f.memoizedProps;
        if (p?.store && typeof p.store.getState === 'function') {
          cachedStore = p.store;
          return cachedStore;
        }
        for (let dep = f.dependencies?.firstContext; dep; dep = dep.next) {
          const v = dep.memoizedValue;
          if (v?.store && typeof v.store.getState === 'function') {
            cachedStore = v.store;
            return cachedStore;
          }
        }
      }
    }
    return null;
  };

  const getHostRouter = () => {
    if (cachedRouter && typeof cachedRouter.navigate === 'function') return cachedRouter;
    const D = docOf();
    if (!D || typeof D.querySelectorAll !== 'function') return null;
    const anchors = D.querySelectorAll(
      '[data-testid="conversation-view"], [data-testid="sidebar-split"], [data-testid="home-greeting"]'
    );
    const list = anchors.length ? anchors : (D.body?.firstElementChild ? [D.body.firstElementChild] : []);
    for (const el of list) {
      for (let f = findFiber(el), d = 0; f && d < 120; f = f.return, d += 1) {
        for (let dep = f.dependencies?.firstContext; dep; dep = dep.next) {
          const v = dep.memoizedValue;
          if (v && typeof v === 'object' && typeof v.navigate === 'function' && typeof v.parseLocation === 'function') {
            cachedRouter = v;
            return cachedRouter;
          }
        }
      }
    }
    return null;
  };

  const getSummariesMap = () => {
    try {
      const st = getHostStore()?.getState?.();
      return st?.trajectorySummaries?.summaries || st?.cascadeTrajectorySummaries || null;
    } catch {
      return null;
    }
  };

  const sanitizeTab = (raw) => {
    if (!raw || typeof raw !== 'object') return null;
    const id = String(raw.id || '').trim();
    if (!id || id === DRAFT_TAB_ID) return null;
    const title = String(raw.title || '').replace(/\s+/g, ' ').trim() || 'Untitled Conversation';
    const project = String(raw.project || '').replace(/\s+/g, ' ').trim();
    const pinnedAtNum = Number(raw.pinnedAt);
    const pinnedAt = Number.isFinite(pinnedAtNum) && pinnedAtNum > 0 ? pinnedAtNum : Date.now();
    return { id, title, project, pinnedAt };
  };

  const readAllStorage = () => {
    const ls = lsOf();
    if (!ls || typeof ls.getItem !== 'function') return { version: 1, scopes: {} };
    try {
      const raw = ls.getItem(STORAGE_KEY);
      if (!raw) return { version: 1, scopes: {} };
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { version: 1, scopes: {} };
      }
      const scopes = parsed.scopes && typeof parsed.scopes === 'object' && !Array.isArray(parsed.scopes)
        ? { ...parsed.scopes }
        : {};
      return { version: 1, scopes };
    } catch {
      return { version: 1, scopes: {} };
    }
  };

  const ensureTabCache = () => {
    const scope = getScopeKey();
    if (cachedTabs !== null && cachedTabsScope === scope) return cachedTabs;
    const data = readAllStorage();
    const rawList = data.scopes[scope];
    const out = [];
    const seen = new Set();
    if (Array.isArray(rawList)) {
      for (const item of rawList) {
        const clean = sanitizeTab(item);
        if (!clean || seen.has(clean.id)) continue;
        seen.add(clean.id);
        out.push(clean);
        if (out.length >= MAX_TABS) break;
      }
    }
    cachedTabs = out;
    cachedTabsScope = scope;
    cachedPinnedSet = seen;
    return cachedTabs;
  };

  const readTabs = () => ensureTabCache();

  const writeTabs = (tabs) => {
    const ls = lsOf();
    const seen = new Set();
    const cleaned = [];
    for (const item of Array.isArray(tabs) ? tabs : []) {
      const clean = sanitizeTab(item);
      if (!clean || seen.has(clean.id)) continue;
      seen.add(clean.id);
      cleaned.push(clean);
      if (cleaned.length >= MAX_TABS) break;
    }
    const scope = getScopeKey();
    cachedTabs = cleaned;
    cachedTabsScope = scope;
    cachedPinnedSet = seen;
    if (ls && typeof ls.setItem === 'function') {
      try {
        const data = readAllStorage();
        data.scopes[scope] = cleaned;
        ls.setItem(STORAGE_KEY, JSON.stringify(data));
      } catch {}
    }
    return cleaned;
  };

  const getTabs = () => readTabs().slice();
  const isPinned = (id) => {
    const key = String(id || '').trim();
    if (!key) return false;
    ensureTabCache();
    return cachedPinnedSet.has(key);
  };

  const getConvViewEl = () => {
    if (cachedConvView && cachedConvView.isConnected !== false) return cachedConvView;
    const D = docOf();
    cachedConvView = D?.querySelector?.('[data-testid="conversation-view"]') || null;
    return cachedConvView;
  };

  const getSidebarSplitEl = () => {
    if (cachedSidebarSplit && cachedSidebarSplit.isConnected !== false) return cachedSidebarSplit;
    const D = docOf();
    cachedSidebarSplit = D?.querySelector?.('[data-testid="sidebar-split"]') || null;
    return cachedSidebarSplit;
  };

  const getActiveConversationId = () => {
    const cv = getConvViewEl();
    if (cv) {
      const attrId = String(cv.getAttribute?.('data-cascade-id') || '').trim();
      if (attrId && attrId !== 'conversation') return attrId;
    }
    const loc = locOf();
    const m = String(loc?.pathname || '').match(PATH_UUID_RE);
    if (m) return m[1];
    try {
      const convo = getHostStore()?.getState?.()?.conversation?.convoState;
      if (convo?.type === 'active' && typeof convo.cascadeId === 'string' && convo.cascadeId) {
        return convo.cascadeId;
      }
      if (convo?.type === 'subagent' && typeof convo.childConversationId === 'string' && convo.childConversationId) {
        return convo.childConversationId;
      }
    } catch {}
    return '';
  };

  const isOnNewConversationRoute = () => {
    if (getActiveConversationId()) return false;
    const pathname = String(locOf()?.pathname || '');
    if (pathname === '/' || pathname === '') return true;
    return Boolean(docOf()?.querySelector?.('[data-testid="home-greeting"]'));
  };

  const resolveDisplayActiveId = () => {
    const actualId = getActiveConversationId();
    if (pendingTargetId === DRAFT_TAB_ID) {
      if (isOnNewConversationRoute() || Date.now() >= pendingTargetUntil) {
        pendingTargetId = '';
        pendingFromId = '';
        pendingTargetUntil = 0;
        return isOnNewConversationRoute() ? DRAFT_TAB_ID : actualId;
      }
      if (actualId && actualId !== pendingFromId) {
        pendingTargetId = '';
        pendingFromId = '';
        pendingTargetUntil = 0;
        return actualId;
      }
      return DRAFT_TAB_ID;
    }
    if (pendingTargetId) {
      if (actualId === pendingTargetId || Date.now() >= pendingTargetUntil) {
        pendingTargetId = '';
        pendingFromId = '';
        pendingTargetUntil = 0;
        return actualId;
      }
      if (actualId && actualId !== pendingFromId) {
        // Navigated to a different conversation externally while transition was pending
        pendingTargetId = '';
        pendingFromId = '';
        pendingTargetUntil = 0;
        return actualId;
      }
      return pendingTargetId;
    }
    if (actualId) return actualId;
    if (draftTabOpen && isOnNewConversationRoute()) return DRAFT_TAB_ID;
    return '';
  };

  const findHostTitlebar = () => {
    if (cachedTitlebar && cachedTitlebar.isConnected !== false) {
      return cachedTitlebar;
    }
    const D = docOf();
    if (!D || typeof D.querySelector !== 'function') return null;
    let tb = D.querySelector('[data-main-content-header] [class*="@container/titlebar"]');
    if (!tb && typeof D.querySelectorAll === 'function') {
      const all = D.querySelectorAll('[class*="@container/titlebar"]');
      for (let i = 0; i < all.length; i += 1) {
        if (all[i].getAttribute?.('data-testid') !== 'pane-title-bar') {
          tb = all[i];
          break;
        }
      }
      if (!tb && all.length) tb = all[0];
    }
    if (!tb) tb = D.querySelector('[class*="@container/titlebar"]');
    if (!tb) {
      cachedTitlebar = null;
      return null;
    }
    if (typeof tb.getBoundingClientRect === 'function') {
      const r = tb.getBoundingClientRect();
      if (r && r.width === 0 && r.height === 0) return null;
    }
    cachedTitlebar = tb;
    return tb;
  };

  const readTitlebarBreadcrumbMeta = (tb) => {
    if (!tb || typeof tb.querySelectorAll !== 'function') return null;
    const segs = Array.from(tb.querySelectorAll('[data-testid="breadcrumb-segment"]'))
      .map((el) => String(el.textContent || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    if (!segs.length) return null;
    if (segs.length >= 2) {
      return { project: segs[0], title: segs[segs.length - 1] };
    }
    return { project: '', title: segs[0] };
  };

  const cleanDocTitle = (raw) =>
    String(raw || '')
      .replace(/\s*[-—|]\s*Antigravity.*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();

  const readSummaryMeta = (id) => {
    const sums = getSummariesMap();
    const entry = sums && id ? sums[id] : null;
    const sum = entry?.summary || entry;
    if (!sum || typeof sum !== 'object') return null;
    const title = String(sum.title || sum.name || sum.summary || '').replace(/\s+/g, ' ').trim();
    const ws = sum.workspaces?.[0] || sum.workspace || null;
    const rawUri = String(ws?.workspaceFolderAbsoluteUri || ws?.rootUri || sum.workspacePath || '').trim();
    let project = '';
    if (rawUri) {
      const seg = rawUri.split(/[\\/]/).filter(Boolean).pop() || '';
      try { project = decodeURIComponent(seg); } catch { project = seg; }
    }
    if (!project) {
      project = String(ws?.displayName || ws?.name || sum.workspaceName || sum.projectName || '')
        .replace(/\s+/g, ' ')
        .trim();
    }
    return title || project ? { title, project } : null;
  };

  const getCurrentConversationMeta = (id) => {
    const tb = findHostTitlebar();
    const bc = readTitlebarBreadcrumbMeta(tb);
    const sum = readSummaryMeta(id);
    const docT = cleanDocTitle(docOf()?.title);
    const title = (bc?.title || sum?.title || docT || 'Untitled Conversation').trim();
    const project = (bc?.project || sum?.project || '').trim();
    return { id, title, project };
  };

  const isVisibleNode = (el) => {
    if (!el || el.hidden === true || el.isConnected === false) return false;
    if (el.getAttribute?.('aria-hidden') === 'true') return false;
    const st = el.style;
    if (st && (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0')) return false;
    return true;
  };

  const readProjectHeaderLabel = (header) => {
    if (!header) return '';
    const attrLabel = String(header.getAttribute?.('data-project-label') || '').replace(/\s+/g, ' ').trim();
    if (attrLabel) return attrLabel;
    const trunc = header.querySelector?.('.truncate');
    if (trunc) {
      const txt = String(trunc.textContent || '').replace(/\s+/g, ' ').trim();
      if (txt) return txt;
    }
    return String(header.textContent || '').replace(/\s+/g, ' ').trim();
  };

  const extractRowProject = (row, idHint = '') => {
    if (!row) return idHint ? (readSummaryMeta(idHint)?.project || '') : '';
    const inStatusGroup = Boolean(
      row.closest?.('[data-testid="session-status-group"], [data-testid="session-status-group-list"]')
    );
    if (!inStatusGroup) {
      let cur = row.parentElement;
      for (let depth = 0; cur && depth < 5; cur = cur.parentElement, depth += 1) {
        if (cur.querySelector?.('[data-testid="pinned-section-header"]')) break;
        const headers = cur.querySelectorAll?.('[data-testid="project-header"]');
        if (headers && headers.length === 1) {
          const header = headers[0];
          if (header && !header.contains(row)) {
            const label = readProjectHeaderLabel(header);
            if (label) return label;
          }
        } else if (headers && headers.length > 1) {
          break;
        }
      }
      const prev = row.previousElementSibling;
      if (prev) {
        const prevHdr =
          prev.getAttribute?.('data-testid') === 'project-header'
            ? prev
            : prev.getAttribute?.('data-testid') === 'project-header-container'
              ? prev.querySelector?.('[data-testid="project-header"]')
              : null;
        if (prevHdr) {
          const label = readProjectHeaderLabel(prevHdr);
          if (label) return label;
        }
      }
    }
    const cid = idHint || rowIdCache.get(row) || row.dataset?.agPtRowId || extractRowConversationId(row);
    return cid ? (readSummaryMeta(cid)?.project || '') : '';
  };

  const extractRowTitle = (row) => {
    if (!row) return 'Untitled Conversation';
    const trunc = row.querySelector?.('.truncate');
    if (trunc) {
      const txt = String(trunc.textContent || '').replace(/\s+/g, ' ').trim();
      if (txt) return txt;
    }
    const clone = row.cloneNode ? row.cloneNode(true) : null;
    if (clone && typeof clone.querySelectorAll === 'function') {
      for (const b of clone.querySelectorAll('.ag-pt-star-btn')) b.remove();
      const txt = String(clone.textContent || '').replace(/\s+/g, ' ').trim();
      if (txt) return txt;
    }
    const raw = String(row.textContent || '').replace(/\s+/g, ' ').trim();
    return raw || 'Untitled Conversation';
  };

  const extractRowConversationId = (row) => {
    if (!row) return '';
    const cached = rowIdCache.get(row);
    if (cached) return cached;
    const dsId = row.dataset?.agPtRowId;
    if (dsId && UUID_RE.test(dsId)) {
      const cleanDs = dsId.match(UUID_RE)[1];
      rowIdCache.set(row, cleanDs);
      return cleanDs;
    }

    const hrefSelf = String(row.getAttribute?.('href') || '');
    const mSelf = hrefSelf.match(PATH_UUID_RE);
    if (mSelf) {
      rowIdCache.set(row, mSelf[1]);
      return mSelf[1];
    }

    const link = row.querySelector?.('a[href*="/c/"]');
    const mLink = String(link?.getAttribute?.('href') || '').match(PATH_UUID_RE);
    if (mLink) {
      rowIdCache.set(row, mLink[1]);
      return mLink[1];
    }

    for (const attr of ['data-cascade-id', 'data-conversation-id', 'data-ag-pt-row-id']) {
      const val = String(row.getAttribute?.(attr) || '').trim();
      if (UUID_RE.test(val)) {
        const hit = val.match(UUID_RE)[1];
        rowIdCache.set(row, hit);
        return hit;
      }
    }

    for (let f = findFiber(row), d = 0; f && d < 14; f = f.return, d += 1) {
      const p = f.memoizedProps;
      if (!p || typeof p !== 'object') continue;
      for (const key of ['cascadeId', 'conversationId', 'id']) {
        const v = p[key];
        if (typeof v === 'string' && UUID_RE.test(v)) {
          const hit = v.match(UUID_RE)[1];
          rowIdCache.set(row, hit);
          return hit;
        }
      }
      for (const nestedKey of ['conversation', 'item', 'summary', 'trajectory']) {
        const obj = p[nestedKey];
        if (!obj || typeof obj !== 'object') continue;
        for (const key of ['cascadeId', 'conversationId', 'id']) {
          const v = obj[key];
          if (typeof v === 'string' && UUID_RE.test(v)) {
            const hit = v.match(UUID_RE)[1];
            rowIdCache.set(row, hit);
            return hit;
          }
        }
      }
    }

    const rowTitle = extractRowTitle(row);
    const sums = getSummariesMap();
    if (sums && rowTitle) {
      for (const [cid, entry] of Object.entries(sums)) {
        const sum = entry?.summary || entry;
        const st = String(sum?.title || sum?.name || '').replace(/\s+/g, ' ').trim();
        if (st && st === rowTitle) {
          rowIdCache.set(row, cid);
          return cid;
        }
      }
    }
    return '';
  };

  const isSummaryWaiting = (sum) =>
    Boolean(sum && (sum.waitingForUser || sum.awaitingApproval || sum.hasPendingInteraction || sum.status === 'WAITING_FOR_USER'));

  const isSummaryRunning = (sum) =>
    Boolean(sum && (sum.notFullyIdle || sum.hasActivity || sum.status === 2 || sum.hasRunningSubagents || sum.status === 'RUNNING'));

  const computeTabStatuses = (tabs, activeId) => {
    const D = docOf();
    const sums = getSummariesMap();
    const statusMap = new Map();

    // Only check sidebar spinners for actually-pinned conversation IDs
    const rowRunningById = new Map();
    const sbScope = getSidebarSplitEl() || D;
    if (tabs.length && sbScope && typeof sbScope.querySelectorAll === 'function') {
      const rows = sbScope.querySelectorAll('[data-testid="conversation-row-sidebar"]');
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i];
        const cid = rowIdCache.get(row) || row.dataset?.agPtRowId || '';
        if (!cid || !cachedPinnedSet.has(cid)) continue;
        const isRowRun =
          row.getAttribute?.('data-ag-cs-row-running') === '1' ||
          Boolean(row.querySelector?.('[data-testid="status-loading-spinner"]'));
        if (isRowRun) rowRunningById.set(cid, true);
      }
    }

    const cv = getConvViewEl();
    for (let i = 0; i < tabs.length; i += 1) {
      const id = tabs[i].id;
      const entry = sums ? sums[id] : null;
      const sum = entry?.summary || entry || null;

      let waiting = isSummaryWaiting(sum);
      let running = isSummaryRunning(sum) || rowRunningById.get(id) === true;

      if (id === activeId && D) {
        const scope = cv || D;
        const waitNode = scope.querySelector?.(WAITING_DOM_SEL);
        if (waitNode && isVisibleNode(waitNode)) waiting = true;
        const runNode = scope.querySelector?.(RUNNING_DOM_SEL);
        if (runNode && isVisibleNode(runNode)) running = true;
        unreadDoneSet.delete(id);
      }

      let state = 'idle';
      if (waiting) {
        state = 'waiting';
        runningSet.delete(id);
      } else if (running) {
        state = 'running';
        runningSet.add(id);
        unreadDoneSet.delete(id);
      } else {
        if (runningSet.has(id)) {
          runningSet.delete(id);
          if (id !== activeId) unreadDoneSet.add(id);
        }
        state = unreadDoneSet.has(id) ? 'done' : 'idle';
      }
      statusMap.set(id, state);
    }
    return statusMap;
  };

  const makeSvgIcon = (kind) => {
    const D = docOf();
    if (!D || typeof D.createElementNS !== 'function') return null;
    const svg = D.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    if (kind === 'close') {
      svg.setAttribute('width', '12');
      svg.setAttribute('height', '12');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '1.6');
      svg.setAttribute('stroke-linecap', 'round');
      const p = D.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', 'M4.5 4.5l7 7M11.5 4.5l-7 7');
      svg.appendChild(p);
      return svg;
    }
    if (kind === 'plus') {
      svg.setAttribute('width', '14');
      svg.setAttribute('height', '14');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '1.6');
      svg.setAttribute('stroke-linecap', 'round');
      const p = D.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', 'M8 3.25v9.5M3.25 8h9.5');
      svg.appendChild(p);
      return svg;
    }
    svg.setAttribute('width', kind === 'star-sm' ? '12' : '13');
    svg.setAttribute('height', kind === 'star-sm' ? '12' : '13');
    svg.setAttribute('fill', kind === 'star-filled' ? 'currentColor' : 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.35');
    svg.setAttribute('stroke-linejoin', 'round');
    const p = D.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', 'M8 1.6l1.86 3.77 4.16.6-3.01 2.93.71 4.14L8 11.08l-3.72 1.96.71-4.14-3.01-2.93 4.16-.6L8 1.6z');
    svg.appendChild(p);
    return svg;
  };

  const buildRouterSearchObj = () => {
    const curSearch = String(locOf()?.search || '');
    if (!curSearch) return undefined;
    try {
      const sp = new URLSearchParams(curSearch);
      const obj = {};
      for (const [k, v] of sp.entries()) {
        if (k === 'conversationId') continue;
        if (k === 'useWebSocket') {
          obj.useWebSocket = v === 'true' ? true : v === 'false' ? false : v;
        } else {
          obj[k] = v;
        }
      }
      return Object.keys(obj).length > 0 ? obj : undefined;
    } catch {
      return undefined;
    }
  };

  const buildNavHref = (id) => {
    const targetPath = `/c/${encodeURIComponent(id)}`;
    const loc = locOf();
    const curSearch = String(loc?.search || '');
    if (!curSearch) return targetPath;
    try {
      const sp = new URLSearchParams(curSearch);
      const keep = new URLSearchParams();
      for (const [k, v] of sp.entries()) {
        if (k === 'conversationId') continue;
        keep.set(k, v);
      }
      const qs = keep.toString();
      return qs ? `${targetPath}?${qs}` : targetPath;
    } catch {
      return targetPath;
    }
  };

  const buildRootNavHref = () => {
    const loc = locOf();
    const curSearch = String(loc?.search || '');
    if (!curSearch) return '/';
    try {
      const sp = new URLSearchParams(curSearch);
      const keep = new URLSearchParams();
      for (const [k, v] of sp.entries()) {
        if (k === 'conversationId') continue;
        keep.set(k, v);
      }
      const qs = keep.toString();
      return qs ? `/?${qs}` : '/';
    } catch {
      return '/';
    }
  };

  const emitHostCustomEvent = (name, detail) => {
    try {
      const W = winOf();
      if (!W || typeof W.dispatchEvent !== 'function') return;
      if (typeof W.CustomEvent === 'function') {
        W.dispatchEvent(new W.CustomEvent(name, { detail }));
      } else if (typeof CustomEvent === 'function') {
        W.dispatchEvent(new CustomEvent(name, { detail }));
      }
    } catch {}
  };

  const preloadConversationRoute = (id) => {
    const cid = String(id || '').trim();
    if (!cid || cid === DRAFT_TAB_ID || cid === lastActiveId || cid === pendingTargetId) return;
    const now = Date.now();
    if (cid === lastPreloadedId && now - lastPreloadedAt < 2000) return;
    lastPreloadedId = cid;
    lastPreloadedAt = now;
    emitHostCustomEvent('ag-usage:preload-conversation', { cascadeId: cid });
    const router = getHostRouter();
    if (!router || typeof router.preloadRoute !== 'function') return;
    try {
      const nextSearch = buildRouterSearchObj();
      const target = nextSearch ? { to: `/c/${cid}`, search: nextSearch } : { to: `/c/${cid}` };
      const maybePromise = router.preloadRoute(target);
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch(() => {});
      }
    } catch {}
  };

  const applyActiveStateToTabNode = (rec, isActive) => {
    if (!rec || rec.active === isActive) return;
    rec.active = isActive;
    rec.el.setAttribute('data-active', isActive ? '1' : '0');
    rec.el.setAttribute('aria-selected', isActive ? 'true' : 'false');
    rec.el.setAttribute('tabindex', isActive ? '0' : '-1');
  };

  const syncPinCurrentButton = (actions, showPinCurrent) => {
    if (!actions) return;
    if (!showPinCurrent) {
      if (cachedPinCurrentBtn && cachedPinCurrentBtn.parentNode === actions) {
        actions.removeChild(cachedPinCurrentBtn);
      }
      return;
    }
    if (!cachedPinCurrentBtn) {
      const D = docOf();
      if (!D) return;
      const pinBtn = D.createElement('button');
      pinBtn.type = 'button';
      pinBtn.className = 'ag-pt-pin-current';
      pinBtn.setAttribute('data-ag-owned', '1');
      pinBtn.setAttribute('title', 'Pin current conversation to top tab bar');
      const starSvg = makeSvgIcon('star-sm');
      if (starSvg) pinBtn.appendChild(starSvg);
      const txt = D.createElement('span');
      txt.textContent = 'Pin current';
      pinBtn.appendChild(txt);
      pinBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const curId = getActiveConversationId();
        if (curId) pinTab(getCurrentConversationMeta(curId));
      });
      cachedPinCurrentBtn = pinBtn;
    }
    if (cachedPinCurrentBtn.parentNode !== actions) {
      actions.appendChild(cachedPinCurrentBtn);
    }
  };

  const applyOptimisticActiveState = (targetId) => {
    if (lastActiveId && lastActiveId !== targetId) {
      const prevRec = tabNodeMap.get(lastActiveId);
      if (prevRec) applyActiveStateToTabNode(prevRec, false);
    }
    const nextRec = tabNodeMap.get(targetId);
    if (nextRec) applyActiveStateToTabNode(nextRec, true);
    if (cachedActions) {
      syncPinCurrentButton(
        cachedActions,
        Boolean(targetId) && targetId !== DRAFT_TAB_ID && !cachedPinnedSet.has(targetId)
      );
    }
    lastActiveId = targetId;
    if (lastTrackOverflow && nextRec) {
      pendingScrollActive = true;
      scheduleLayoutMetrics();
    }
  };

  const collectKnownConversationIds = () => {
    const known = new Set();
    const sums = getSummariesMap();
    if (sums && typeof sums === 'object') {
      for (const k of Object.keys(sums)) {
        if (k) known.add(k);
      }
    }
    const D = docOf();
    const sbScope = getSidebarSplitEl() || D;
    if (sbScope && typeof sbScope.querySelectorAll === 'function') {
      const rows = sbScope.querySelectorAll('[data-testid="conversation-row-sidebar"]');
      for (let i = 0; i < rows.length; i += 1) {
        const cid = rowIdCache.get(rows[i]) || rows[i].dataset?.agPtRowId || extractRowConversationId(rows[i]);
        if (cid) known.add(cid);
      }
    }
    const curActive = getActiveConversationId();
    if (curActive) known.add(curActive);
    ensureTabCache();
    for (const id of cachedPinnedSet) {
      if (id) known.add(id);
    }
    return known;
  };

  const focusNewConversationInput = () => {
    try {
      const D = docOf();
      const input = D?.querySelector?.('[data-testid="agent-input-box"] [contenteditable="true"], [data-testid="agent-input-box"] textarea');
      input?.focus?.();
    } catch {}
  };

  const navigateToNewConversation = () => {
    let navigated = false;
    const router = getHostRouter();
    if (router && typeof router.navigate === 'function') {
      try {
        const nextSearch = buildRouterSearchObj();
        router.navigate(nextSearch ? { to: '/', search: nextSearch } : { to: '/' });
        navigated = true;
      } catch {}
    }
    if (!navigated) {
      const D = docOf();
      const newBtn = D?.querySelector?.('[data-testid="new-conversation-button"], [data-testid="app-icon-new-conversation-button"]');
      if (newBtn && typeof newBtn.click === 'function') {
        newBtn.click();
        navigated = true;
      }
    }
    if (!navigated) {
      const W = winOf();
      const href = buildRootNavHref();
      if (W?.history && typeof W.history.pushState === 'function') {
        try {
          W.history.pushState(null, '', href);
          if (typeof PopStateEvent === 'function' && typeof W.dispatchEvent === 'function') {
            W.dispatchEvent(new PopStateEvent('popstate', { state: null }));
          }
          navigated = true;
        } catch {}
      }
    }
    return navigated;
  };

  const openNewConversationTab = () => {
    lastExplicitConvNavAt = 0;
    draftKnownIds = collectKnownConversationIds();
    draftTabOpen = true;
    if (!isOnNewConversationRoute()) {
      pendingFromId = getActiveConversationId();
      pendingTargetId = DRAFT_TAB_ID;
      pendingTargetUntil = Date.now() + 800;
      navigateToNewConversation();
    }
    if (isOnNewConversationRoute()) {
      pendingTargetId = '';
      pendingFromId = '';
      pendingTargetUntil = 0;
    }
    dirtyBar = true;
    dirtyLayout = true;
    pendingScrollActive = true;
    if (enabled && !destroyed) {
      renderNow(true);
    }
    setTimeout(focusNewConversationInput, 80);
    return true;
  };

  const closeDraftTab = () => {
    draftTabOpen = false;
    draftKnownIds = null;
    if (pendingTargetId === DRAFT_TAB_ID) {
      pendingTargetId = '';
      pendingFromId = '';
      pendingTargetUntil = 0;
    }
    dirtyBar = true;
    dirtyLayout = true;
    scheduleRender(false);
  };

  const maybePromoteDraftTab = (actualId) => {
    ensureTabCache();
    if (!draftTabOpen || !actualId || actualId === DRAFT_TAB_ID || cachedPinnedSet.has(actualId)) {
      return false;
    }
    const cameFromDraft =
      wasOnNewConversationRoute || lastActiveId === DRAFT_TAB_ID || pendingTargetId === DRAFT_TAB_ID;
    if (!cameFromDraft) return false;
    if (Date.now() - lastExplicitConvNavAt <= 1500) return false;
    if (draftKnownIds && draftKnownIds.has(actualId)) return false;

    draftTabOpen = false;
    draftKnownIds = null;
    pendingTargetId = '';
    pendingFromId = '';
    pendingTargetUntil = 0;
    const meta = getCurrentConversationMeta(actualId);
    pinTab(meta);
    dirtySidebar = true;
    dirtyBar = true;
    dirtyStatus = true;
    dirtyLayout = true;
    return true;
  };

  const navigateToConversation = (id) => {
    const t0 = perfNow();
    const cid = String(id || '').trim();
    if (!cid) return false;

    const curActive = getActiveConversationId();
    // Same-tab click or already navigating to this exact tab -> no-op
    if ((curActive && curActive === cid && (!pendingTargetId || pendingTargetId === cid)) ||
        (pendingTargetId === cid && Date.now() < pendingTargetUntil)) {
      unreadDoneSet.delete(cid);
      applyOptimisticActiveState(cid);
      return false;
    }

    unreadDoneSet.delete(cid);
    pendingFromId = curActive;
    pendingTargetId = cid;
    pendingTargetUntil = Date.now() + 800;

    // Synchronously flip active visual state (<0.1ms) BEFORE router triggers React re-render
    applyOptimisticActiveState(cid);

    let navigated = false;
    const router = getHostRouter();
    if (router && typeof router.navigate === 'function') {
      try {
        const nextSearch = buildRouterSearchObj();
        router.navigate(nextSearch ? { to: `/c/${cid}`, search: nextSearch } : { to: `/c/${cid}` });
        navigated = true;
      } catch {}
    }

    if (!navigated) {
      const D = docOf();
      const sbScope = getSidebarSplitEl() || D;
      if (sbScope && typeof sbScope.querySelectorAll === 'function') {
        const rows = sbScope.querySelectorAll('[data-testid="conversation-row-sidebar"]');
        for (let i = 0; i < rows.length; i += 1) {
          const row = rows[i];
          if (extractRowConversationId(row) === cid && typeof row.click === 'function') {
            row.click();
            navigated = true;
            break;
          }
        }
      }
    }

    if (!navigated) {
      const W = winOf();
      const href = buildNavHref(cid);
      if (W?.history && typeof W.history.pushState === 'function') {
        try {
          W.history.pushState(null, '', href);
          if (typeof PopStateEvent === 'function' && typeof W.dispatchEvent === 'function') {
            W.dispatchEvent(new PopStateEvent('popstate', { state: null }));
          }
          navigated = true;
        } catch {}
      }
    }

    if (navigated) {
      emitHostCustomEvent('ag-usage:route-change', { cascadeId: cid });
      // If navigation already updated activeId synchronously (e.g. row.click / pushState), clear pending guard
      if (getActiveConversationId() === cid) {
        pendingTargetId = '';
        pendingFromId = '';
        pendingTargetUntil = 0;
      }
      dirtyBar = true;
      dirtyStatus = true;
      dirtyLayout = true;
      scheduleRender(true);
    } else {
      pendingTargetId = '';
      pendingFromId = '';
      pendingTargetUntil = 0;
    }

    recordSpan('pinnedTabs.navigate', t0);
    return navigated;
  };

  const syncTitleMetadataIfChanged = (tabs, activeId) => {
    if (!activeId || !cachedPinnedSet.has(activeId)) return tabs;
    const idx = tabs.findIndex((t) => t.id === activeId);
    if (idx < 0) return tabs;
    const meta = getCurrentConversationMeta(activeId);
    const cur = tabs[idx];
    const nextTitle = meta.title && meta.title !== 'Untitled Conversation' ? meta.title : cur.title;
    const nextProject = meta.project || cur.project;
    if (nextTitle !== cur.title || nextProject !== cur.project) {
      const next = tabs.slice();
      next[idx] = { ...cur, title: nextTitle, project: nextProject };
      return writeTabs(next);
    }
    return tabs;
  };

  const pinTab = (meta) => {
    const clean = sanitizeTab(meta);
    if (!clean) return readTabs();
    const cur = readTabs();
    const idx = cur.findIndex((t) => t.id === clean.id);
    if (idx >= 0) {
      const next = cur.slice();
      next[idx] = {
        ...cur[idx],
        title: clean.title && clean.title !== 'Untitled Conversation' ? clean.title : cur[idx].title,
        project: clean.project || cur[idx].project,
      };
      const saved = writeTabs(next);
      dirtyBar = true;
      dirtySidebar = true;
      dirtyLayout = true;
      scheduleRender(false);
      return saved;
    }
    const next = cur.length >= MAX_TABS ? [...cur.slice(1), clean] : [...cur, clean];
    const saved = writeTabs(next);
    dirtyBar = true;
    dirtySidebar = true;
    dirtyStatus = true;
    dirtyLayout = true;
    scheduleRender(false);
    return saved;
  };

  const unpinTab = (id) => {
    const cid = String(id || '').trim();
    if (!cid) return readTabs();
    unreadDoneSet.delete(cid);
    runningSet.delete(cid);
    const next = readTabs().filter((t) => t.id !== cid);
    const saved = writeTabs(next);
    dirtyBar = true;
    dirtySidebar = true;
    dirtyLayout = true;
    scheduleRender(false);
    return saved;
  };

  const togglePin = (meta) => {
    const clean = sanitizeTab(meta);
    if (!clean) return readTabs();
    return isPinned(clean.id) ? unpinTab(clean.id) : pinTab(clean);
  };

  const reorderTab = (fromIndex, toIndex) => {
    const cur = readTabs();
    if (
      !Number.isInteger(fromIndex) ||
      !Number.isInteger(toIndex) ||
      fromIndex < 0 ||
      fromIndex >= cur.length ||
      toIndex < 0 ||
      toIndex >= cur.length ||
      fromIndex === toIndex
    ) {
      return cur;
    }
    const next = cur.slice();
    const [moved] = next.splice(fromIndex, 1);
    next.splice(toIndex, 0, moved);
    const saved = writeTabs(next);
    dirtyBar = true;
    dirtyLayout = true;
    scheduleRender(false);
    return saved;
  };

  const updateScrollFades = (bar) => {
    const wrap = (bar === cachedBar && cachedTrackWrap) ? cachedTrackWrap : bar?.querySelector?.('.ag-pt-track-wrap');
    const track = (bar === cachedBar && cachedTrack) ? cachedTrack : bar?.querySelector?.('.ag-pt-track');
    if (!wrap || !track) return;
    const sw = track.scrollWidth;
    const cw = track.clientWidth;
    const sl = track.scrollLeft;
    const overflow = sw - cw > 2;
    lastTrackOverflow = overflow;
    const fadeLeft = overflow && sl > 2 ? '1' : '0';
    const fadeRight = overflow && sl + cw < sw - 2 ? '1' : '0';
    if (fadeLeft !== lastFadeLeft) {
      lastFadeLeft = fadeLeft;
      wrap.setAttribute('data-fade-left', fadeLeft);
    }
    if (fadeRight !== lastFadeRight) {
      lastFadeRight = fadeRight;
      wrap.setAttribute('data-fade-right', fadeRight);
    }
  };

  const ensureActiveTabVisible = () => {
    if (!cachedTrack || !lastActiveId || !lastTrackOverflow) return;
    const rec = tabNodeMap.get(lastActiveId);
    if (!rec || !rec.el) return;
    const track = cachedTrack;
    const cw = track.clientWidth;
    const sw = track.scrollWidth;
    if (sw <= cw + 2) {
      lastTrackOverflow = false;
      return;
    }
    const left = rec.el.offsetLeft;
    const width = rec.el.offsetWidth;
    if (typeof left === 'number' && typeof width === 'number' && width > 0) {
      const sl = track.scrollLeft;
      if (left < sl) {
        track.scrollLeft = Math.max(0, left - 8);
      } else if (left + width > sl + cw) {
        track.scrollLeft = Math.min(sw - cw, left + width - cw + 8);
      }
    }
  };

  const isUsableOverlayEl = (el) => {
    if (!el || el.isConnected === false) return false;
    if (el.getAttribute?.('aria-hidden') === 'true') return false;
    const cls = String(el.className || '');
    if (/(?:^|\s)(?:h-0|w-0)(?:\s|$)/.test(cls)) return false;
    if (typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    return Boolean(r && r.width > 0 && r.height > 0);
  };

  const findTopLeftControlsOverlay = (D) => {
    if (!D) return null;
    const anchor = D.querySelector?.(
      '[data-testid="sidebar-toggle"], [data-testid="sidebar-search-button"], [data-testid="app-icon-new-conversation-button"]'
    );
    const direct = anchor?.closest?.('div.absolute.left-0.top-0') || null;
    if (direct && isUsableOverlayEl(direct)) return direct;
    const candidates = D.querySelectorAll?.('div.absolute.left-0.top-0');
    if (candidates && candidates.length) {
      for (let i = 0; i < candidates.length; i += 1) {
        if (isUsableOverlayEl(candidates[i])) return candidates[i];
      }
    }
    return direct;
  };

  const findTopRightControlsOverlay = (D) => {
    if (!D) return null;
    const auxToggle = D.querySelector?.(
      '[data-testid="toggle-aux-sidebar"], [data-testid="toggle-side-panel"], [data-testid="toggle-right-sidebar"], [data-testid="aux-sidebar-toggle"]'
    );
    if (auxToggle) {
      const container = auxToggle.closest?.('div.absolute.right-0') || auxToggle;
      if (isUsableOverlayEl(container)) return container;
      return container;
    }
    const candidates = D.querySelectorAll?.('div.absolute.right-0.top-0');
    if (candidates && candidates.length) {
      for (let i = 0; i < candidates.length; i += 1) {
        if (isUsableOverlayEl(candidates[i])) return candidates[i];
      }
    }
    return null;
  };

  const observeLayoutTargets = (host, overlay, rightOverlay) => {
    if (!resizeObserver || typeof resizeObserver.observe !== 'function') return;
    if (observedHostEl && (observedHostEl !== host || observedHostEl.isConnected === false)) {
      try { resizeObserver.unobserve?.(observedHostEl); } catch {}
      observedHostEl = null;
    }
    if (host && host.isConnected !== false && observedHostEl !== host) {
      observedHostEl = host;
      try { resizeObserver.observe(host); } catch {}
    }
    if (observedOverlayEl && (observedOverlayEl !== overlay || observedOverlayEl.isConnected === false)) {
      try { resizeObserver.unobserve?.(observedOverlayEl); } catch {}
      observedOverlayEl = null;
    }
    if (overlay && overlay.isConnected !== false && observedOverlayEl !== overlay) {
      observedOverlayEl = overlay;
      try { resizeObserver.observe(overlay); } catch {}
    }
    if (observedRightOverlayEl && (observedRightOverlayEl !== rightOverlay || observedRightOverlayEl.isConnected === false)) {
      try { resizeObserver.unobserve?.(observedRightOverlayEl); } catch {}
      observedRightOverlayEl = null;
    }
    if (rightOverlay && rightOverlay.isConnected !== false && observedRightOverlayEl !== rightOverlay) {
      observedRightOverlayEl = rightOverlay;
      try { resizeObserver.observe(rightOverlay); } catch {}
    }
  };

  const updateLeftControlsInset = (bar) => {
    if (!bar) return;
    const D = docOf();
    const host = bar.parentElement;
    if (!D || !host || typeof host.getBoundingClientRect !== 'function') return;
    const overlay = findTopLeftControlsOverlay(D);
    const rightOverlay = findTopRightControlsOverlay(D);
    observeLayoutTargets(host, overlay, rightOverlay);

    const hostRect = host.getBoundingClientRect();
    if (!hostRect || (hostRect.width <= 0 && hostRect.height <= 0)) {
      return;
    }

    const winControls = D.querySelector?.('[data-testid="custom-window-controls"]');
    let rightOverlap = 0;
    if (winControls && typeof winControls.getBoundingClientRect === 'function') {
      const wcRect = winControls.getBoundingClientRect();
      if (
        wcRect &&
        wcRect.width > 0 &&
        wcRect.height > 0 &&
        wcRect.top < hostRect.top + 48 &&
        wcRect.bottom > hostRect.top &&
        wcRect.left < hostRect.right
      ) {
        rightOverlap = Math.max(rightOverlap, Math.ceil(hostRect.right - wcRect.left));
      }
    }
    if (rightOverlay && isUsableOverlayEl(rightOverlay)) {
      const roRect = rightOverlay.getBoundingClientRect();
      if (
        roRect &&
        roRect.width > 0 &&
        roRect.height > 0 &&
        roRect.top < hostRect.top + 48 &&
        roRect.bottom > hostRect.top &&
        roRect.left < hostRect.right
      ) {
        rightOverlap = Math.max(rightOverlap, Math.ceil(hostRect.right - roRect.left));
      }
    }
    if (rightOverlap > 0) {
      const nextRightVal = `${rightOverlap}px`;
      if (rightOverlap !== lastRightInsetPx || bar.style?.getPropertyValue?.('--ag-pt-right-inset') !== nextRightVal) {
        lastRightInsetPx = rightOverlap;
        bar.style?.setProperty?.('--ag-pt-right-inset', nextRightVal);
      }
    } else if (lastRightInsetPx !== null || bar.style?.getPropertyValue?.('--ag-pt-right-inset')) {
      lastRightInsetPx = null;
      bar.style?.removeProperty?.('--ag-pt-right-inset');
    }

    if (!overlay || typeof overlay.getBoundingClientRect !== 'function') {
      if (lastLeftInsetPx !== null || bar.style?.getPropertyValue?.('--ag-pt-left-inset')) {
        lastLeftInsetPx = null;
        bar.style?.removeProperty?.('--ag-pt-left-inset');
      }
      return;
    }
    const ovRect = overlay.getBoundingClientRect();
    if (!ovRect || ovRect.width <= 0) {
      if (lastLeftInsetPx !== null || bar.style?.getPropertyValue?.('--ag-pt-left-inset')) {
        lastLeftInsetPx = null;
        bar.style?.removeProperty?.('--ag-pt-left-inset');
      }
      return;
    }
    const overlap = Math.max(0, Math.ceil(ovRect.right - hostRect.left));
    const nextVal = `${overlap}px`;
    if (overlap !== lastLeftInsetPx || bar.style?.getPropertyValue?.('--ag-pt-left-inset') !== nextVal) {
      lastLeftInsetPx = overlap;
      bar.style?.setProperty?.('--ag-pt-left-inset', nextVal);
    }
  };

  const flushLayoutMetrics = () => {
    layoutRafId = 0;
    if (!enabled || destroyed) return;
    const bar = (cachedBar && cachedBar.isConnected !== false) ? cachedBar : docOf()?.getElementById?.(BAR_ID);
    if (!bar || bar.getAttribute('data-empty') === '1') {
      dirtyLayout = false;
      pendingScrollActive = false;
      return;
    }
    if (dirtyLayout) {
      dirtyLayout = false;
      updateLeftControlsInset(bar);
      updateScrollFades(bar);
    }
    if (pendingScrollActive) {
      pendingScrollActive = false;
      ensureActiveTabVisible();
      updateScrollFades(bar);
    }
  };

  const scheduleLayoutMetrics = () => {
    if (!enabled || destroyed || layoutRafId) return;
    const raf = typeof G.requestAnimationFrame === 'function' ? G.requestAnimationFrame : null;
    if (raf) {
      let ran = false;
      const id = raf(() => {
        ran = true;
        flushLayoutMetrics();
      });
      if (!ran) layoutRafId = id;
    } else {
      flushLayoutMetrics();
    }
  };

  const clearDragMarks = (bar) => {
    if (!bar || typeof bar.querySelectorAll !== 'function') return;
    for (const el of bar.querySelectorAll('.ag-pt-tab[data-drag-over]')) {
      el.removeAttribute('data-drag-over');
    }
  };

  const formatTabTooltip = (title, project, status) => {
    const statusText = STATUS_LABELS[status] || STATUS_LABELS.idle;
    return `${project ? `${project} / ` : ''}${title} — ${statusText}`;
  };

  const createTabRecord = (tab, isActive, status) => {
    const D = docOf();
    const tabId = tab.id;
    const isDraft = tabId === DRAFT_TAB_ID;

    const el = D.createElement('div');
    el.className = 'ag-pt-tab';
    el.setAttribute('role', 'tab');
    el.setAttribute('tabindex', isActive ? '0' : '-1');
    el.setAttribute('aria-selected', isActive ? 'true' : 'false');
    el.setAttribute('data-ag-owned', '1');
    el.setAttribute('data-tab-id', tabId);
    el.setAttribute('data-active', isActive ? '1' : '0');
    if (isDraft) {
      el.setAttribute('data-draft', '1');
      el.setAttribute('draggable', 'false');
      el.setAttribute('title', 'New conversation — sends & pins to top bar');
    } else {
      el.setAttribute('draggable', 'true');
      el.setAttribute('title', formatTabTooltip(tab.title, tab.project, status));
    }

    const dot = D.createElement('span');
    dot.className = 'ag-pt-dot';
    dot.setAttribute('data-ag-owned', '1');
    dot.setAttribute('data-status', status);
    dot.setAttribute('aria-hidden', 'true');
    el.appendChild(dot);

    const label = D.createElement('span');
    label.className = 'ag-pt-label';
    label.setAttribute('data-ag-owned', '1');
    label.textContent = tab.title;
    el.appendChild(label);

    const closeBtn = D.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'ag-pt-close';
    closeBtn.setAttribute('data-ag-owned', '1');
    closeBtn.setAttribute('aria-label', isDraft ? 'Close new conversation tab' : `Unpin ${tab.title}`);
    closeBtn.setAttribute('title', isDraft ? 'Close tab' : 'Unpin tab');
    const closeSvg = makeSvgIcon('close');
    if (closeSvg) closeBtn.appendChild(closeSvg);
    else closeBtn.textContent = '×';

    closeBtn.addEventListener('mousedown', (ev) => {
      ev.stopPropagation();
    });
    closeBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (isDraft) closeDraftTab();
      else unpinTab(tabId);
    });
    el.appendChild(closeBtn);

    if (!isDraft) {
      el.addEventListener('pointerenter', () => {
        preloadConversationRoute(tabId);
      });
    }
    el.addEventListener('mousedown', (ev) => {
      if (ev.button === 1) {
        ev.preventDefault();
        return;
      }
      if (ev.button === 0 && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey && !ev.altKey) {
        if (ev.target && ev.target.closest?.('.ag-pt-close')) return;
        if (isDraft) {
          openNewConversationTab();
        } else {
          lastExplicitConvNavAt = Date.now();
          navigateToConversation(tabId);
        }
      }
    });
    el.addEventListener('auxclick', (ev) => {
      if (ev.button === 1) {
        ev.preventDefault();
        ev.stopPropagation();
        if (isDraft) closeDraftTab();
        else unpinTab(tabId);
      }
    });
    el.addEventListener('click', (ev) => {
      if (ev.button !== 0) return;
      if (ev.target && ev.target.closest?.('.ag-pt-close')) return;
      if (isDraft) {
        openNewConversationTab();
      } else {
        lastExplicitConvNavAt = Date.now();
        navigateToConversation(tabId);
      }
    });
    el.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        if (isDraft) {
          openNewConversationTab();
        } else {
          lastExplicitConvNavAt = Date.now();
          navigateToConversation(tabId);
        }
      } else if (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft') {
        const track = cachedTrack || cachedBar?.querySelector?.('.ag-pt-track');
        const children = track?.children;
        if (!children || !children.length) return;
        const curIdx = Array.prototype.indexOf.call(children, el);
        if (curIdx < 0) return;
        const nextIdx = (curIdx + (ev.key === 'ArrowRight' ? 1 : -1) + children.length) % children.length;
        children[nextIdx]?.focus?.();
      }
    });

    if (!isDraft) {
      el.addEventListener('dragstart', (ev) => {
        dragFromId = tabId;
        el.setAttribute('data-dragging', '1');
        if (ev.dataTransfer) {
          try {
            ev.dataTransfer.effectAllowed = 'move';
            ev.dataTransfer.setData('text/plain', tabId);
          } catch {}
        }
      });
      el.addEventListener('dragover', (ev) => {
        if (!dragFromId || dragFromId === tabId) return;
        ev.preventDefault();
        if (ev.dataTransfer) {
          try { ev.dataTransfer.dropEffect = 'move'; } catch {}
        }
        const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
        const side = rect && ev.clientX >= rect.left + rect.width / 2 ? 'after' : 'before';
        clearDragMarks(cachedBar);
        el.setAttribute('data-drag-over', side);
      });
      el.addEventListener('dragleave', () => {
        el.removeAttribute('data-drag-over');
      });
      el.addEventListener('drop', (ev) => {
        ev.preventDefault();
        const side = el.getAttribute('data-drag-over') || 'before';
        clearDragMarks(cachedBar);
        const fromId = dragFromId;
        dragFromId = '';
        if (!fromId || fromId === tabId || fromId === DRAFT_TAB_ID || tabId === DRAFT_TAB_ID) return;
        const cur = readTabs();
        const fromIdx = cur.findIndex((t) => t.id === fromId);
        const targetIdx = cur.findIndex((t) => t.id === tabId);
        if (fromIdx < 0 || targetIdx < 0) return;
        let toIdx = side === 'after' ? targetIdx + 1 : targetIdx;
        if (fromIdx < toIdx) toIdx -= 1;
        reorderTab(fromIdx, toIdx);
      });
      el.addEventListener('dragend', () => {
        dragFromId = '';
        el.removeAttribute('data-dragging');
        clearDragMarks(cachedBar);
      });
    }

    return {
      el,
      dot,
      label,
      closeBtn,
      title: tab.title,
      project: tab.project,
      status,
      active: isActive,
    };
  };

  const ensureBarMounted = () => {
    const D = docOf();
    if (!D) return { bar: null, tb: null, justMounted: false };
    const tb = findHostTitlebar();
    let bar = (cachedBar && cachedBar.isConnected !== false) ? cachedBar : (D.getElementById?.(BAR_ID) || null);
    let justMounted = false;
    if (!tb || !tb.parentElement || !tb.parentElement.parentElement) {
      return { bar, tb, justMounted };
    }
    const tbWrapper = tb.parentElement;
    const hostCol = tbWrapper.parentElement;
    if (!bar) {
      bar = D.createElement('div');
      bar.id = BAR_ID;
      bar.className = 'ag-pt-bar agy-layout-vars';
      bar.setAttribute('data-ag-owned', '1');
      bar.setAttribute('data-prism-ignore', '1');
      bar.setAttribute('role', 'tablist');
      bar.setAttribute('aria-label', 'Pinned conversations');
      bar.setAttribute('data-empty', '1');

      const trackWrap = D.createElement('div');
      trackWrap.className = 'ag-pt-track-wrap';
      trackWrap.setAttribute('data-ag-owned', '1');
      trackWrap.setAttribute('data-fade-left', '0');
      trackWrap.setAttribute('data-fade-right', '0');

      const track = D.createElement('div');
      track.className = 'ag-pt-track';
      track.setAttribute('data-ag-owned', '1');
      track.addEventListener('scroll', () => updateScrollFades(bar), { passive: true });
      track.addEventListener('wheel', (ev) => {
        if (track.scrollWidth <= track.clientWidth + 2) return;
        if (Math.abs(ev.deltaY) > Math.abs(ev.deltaX) && ev.deltaY !== 0) {
          ev.preventDefault();
          track.scrollLeft += ev.deltaY;
          updateScrollFades(bar);
        }
      }, { passive: false });

      trackWrap.appendChild(track);
      bar.appendChild(trackWrap);

      const newTabBtn = D.createElement('button');
      newTabBtn.type = 'button';
      newTabBtn.className = 'ag-pt-new-tab';
      newTabBtn.setAttribute('data-ag-owned', '1');
      newTabBtn.setAttribute('aria-label', 'New conversation tab');
      newTabBtn.setAttribute('title', 'New conversation (pins to top bar)');
      const plusSvg = makeSvgIcon('plus');
      if (plusSvg) newTabBtn.appendChild(plusSvg);
      else newTabBtn.textContent = '+';
      newTabBtn.addEventListener('mousedown', (ev) => {
        ev.stopPropagation();
      });
      newTabBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openNewConversationTab();
      });
      bar.appendChild(newTabBtn);

      const actions = D.createElement('div');
      actions.className = 'ag-pt-actions';
      actions.setAttribute('data-ag-owned', '1');
      bar.appendChild(actions);

      cachedBar = bar;
      cachedTrackWrap = trackWrap;
      cachedTrack = track;
      cachedNewTabBtn = newTabBtn;
      cachedActions = actions;
      cachedPinCurrentBtn = null;
      lastBarEmpty = true;
      lastFadeLeft = '0';
      lastFadeRight = '0';
      lastLeftInsetPx = null;
      lastRightInsetPx = null;
      lastRenderedOrderKey = '';
      tabNodeMap.clear();
      dirtyLayout = true;
      justMounted = true;
    } else if (bar !== cachedBar) {
      cachedBar = bar;
      cachedTrackWrap = bar.querySelector?.('.ag-pt-track-wrap') || null;
      cachedTrack = bar.querySelector?.('.ag-pt-track') || null;
      cachedNewTabBtn = bar.querySelector?.('.ag-pt-new-tab') || null;
      cachedActions = bar.querySelector?.('.ag-pt-actions') || null;
      cachedPinCurrentBtn = bar.querySelector?.('.ag-pt-pin-current') || null;
      lastLeftInsetPx = null;
      lastRightInsetPx = null;
      dirtyLayout = true;
      justMounted = true;
    }

    if (bar.parentElement !== hostCol || bar.nextElementSibling !== tbWrapper) {
      hostCol.insertBefore(bar, tbWrapper);
      dirtyLayout = true;
      justMounted = true;
    }
    return { bar, tb, justMounted };
  };

  const decorateSidebarRows = () => {
    const t0 = perfNow();
    const D = docOf();
    const sbScope = getSidebarSplitEl() || D;
    if (!sbScope || typeof sbScope.querySelectorAll !== 'function') return;
    ensureTabCache();
    const rows = sbScope.querySelectorAll('[data-testid="conversation-row-sidebar"]');
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      const cid = rowIdCache.get(row) || row.dataset?.agPtRowId || extractRowConversationId(row);
      if (!cid) continue;
      if (row.dataset && row.dataset.agPtRowId !== cid) row.dataset.agPtRowId = cid;

      const hasStatus = Boolean(row.querySelector?.('.agy-row-status'));
      const hasActions = Boolean(row.querySelector?.('.agy-row-actions'));
      if (hasStatus) {
        if (row.getAttribute?.('data-ag-pt-has-status') !== '1') row.setAttribute?.('data-ag-pt-has-status', '1');
      } else if (row.getAttribute?.('data-ag-pt-has-status') !== null) {
        row.removeAttribute?.('data-ag-pt-has-status');
      }
      if (hasActions) {
        if (row.getAttribute?.('data-ag-pt-has-actions') !== '1') row.setAttribute?.('data-ag-pt-has-actions', '1');
      } else if (row.getAttribute?.('data-ag-pt-has-actions') !== null) {
        row.removeAttribute?.('data-ag-pt-has-actions');
      }
      if (row.getAttribute?.('data-ag-pt-has-star') !== '1') row.setAttribute?.('data-ag-pt-has-star', '1');

      const starred = cachedPinnedSet.has(cid);
      const cached = rowStarBtnCache.get(row);
      if (cached && cached.btn.parentNode === row && cached.starred === starred && cached.cid === cid) {
        continue;
      }

      let starBtn = (cached && cached.btn.parentNode === row) ? cached.btn : row.querySelector?.('.ag-pt-star-btn');
      if (!starBtn) {
        starBtn = D.createElement('button');
        starBtn.type = 'button';
        starBtn.className = 'ag-pt-star-btn';
        starBtn.draggable = false;
        starBtn.setAttribute('draggable', 'false');
        starBtn.setAttribute('data-ag-owned', '1');
        starBtn.setAttribute('data-prism-ignore', '1');
        starBtn.addEventListener('mousedown', (ev) => {
          ev.stopPropagation();
        });
        starBtn.addEventListener('dragstart', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
        });
        starBtn.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          ev.stopImmediatePropagation?.();
          const btnRow = starBtn.closest?.('[data-testid="conversation-row-sidebar"]') || row;
          const idNow = rowIdCache.get(btnRow) || btnRow?.dataset?.agPtRowId || extractRowConversationId(btnRow);
          if (!idNow) return;
          togglePin({
            id: idNow,
            title: extractRowTitle(btnRow),
            project: extractRowProject(btnRow, idNow),
          });
        });
        row.appendChild(starBtn);
      }

      const wantAttr = starred ? 'true' : 'false';
      const prevStarred = starBtn.getAttribute('data-starred');
      if (prevStarred !== wantAttr || !starBtn.firstChild) {
        const title = extractRowTitle(row);
        starBtn.setAttribute('data-starred', wantAttr);
        starBtn.setAttribute('aria-pressed', wantAttr);
        starBtn.setAttribute('aria-label', starred ? `Unpin ${title} from top bar` : `Pin ${title} to top bar`);
        starBtn.setAttribute('title', starred ? 'Unpin from top bar' : 'Pin to top bar');
        while (starBtn.firstChild) starBtn.removeChild(starBtn.firstChild);
        const icon = makeSvgIcon(starred ? 'star-filled' : 'star-outline');
        if (icon) starBtn.appendChild(icon);
        else starBtn.textContent = starred ? '★' : '☆';
      }
      rowStarBtnCache.set(row, { btn: starBtn, starred, cid });
    }
    recordSpan('pinnedTabs.decorateSidebar', t0);
  };

  const patchTabStatusesOnly = (tabs, activeId) => {
    const t0 = perfNow();
    if (!tabs.length || !tabNodeMap.size) return;
    const statusMap = computeTabStatuses(tabs, activeId);
    let updatedTabs = null;
    for (let i = 0; i < tabs.length; i += 1) {
      const tab = tabs[i];
      const rec = tabNodeMap.get(tab.id);
      if (!rec) continue;
      let tipDirty = false;
      const nextStatus = statusMap.get(tab.id) || 'idle';
      if (rec.status !== nextStatus) {
        rec.status = nextStatus;
        rec.dot.setAttribute('data-status', nextStatus);
        tipDirty = true;
      }
      if (tab.title === 'Untitled Conversation' || tab.title === DRAFT_TAB_TITLE) {
        const meta = tab.id === activeId ? getCurrentConversationMeta(tab.id) : readSummaryMeta(tab.id);
        if (meta && meta.title && meta.title !== 'Untitled Conversation' && meta.title !== DRAFT_TAB_TITLE) {
          if (!updatedTabs) updatedTabs = tabs.slice();
          updatedTabs[i] = {
            ...tab,
            title: meta.title,
            project: meta.project || tab.project,
          };
          rec.title = meta.title;
          rec.label.textContent = meta.title;
          rec.closeBtn.setAttribute('aria-label', `Unpin ${meta.title}`);
          if (meta.project) rec.project = meta.project;
          tipDirty = true;
        }
      }
      if (tipDirty) {
        rec.el.setAttribute('title', formatTabTooltip(rec.title, rec.project, nextStatus));
      }
    }
    if (updatedTabs) {
      writeTabs(updatedTabs);
    }
    recordSpan('pinnedTabs.statusPoll', t0);
  };

  const renderBar = (tabs, activeId, syncLayoutNow) => {
    const { bar, tb, justMounted } = ensureBarMounted();
    if (!bar) return;

    const displayTabs = draftTabOpen
      ? [...tabs, { id: DRAFT_TAB_ID, title: DRAFT_TAB_TITLE, project: '', pinnedAt: 0 }]
      : tabs;
    const displayIdSet = new Set(displayTabs.map((t) => t.id));
    const isEmpty = displayTabs.length === 0;
    const becameNonEmpty = lastBarEmpty !== isEmpty && !isEmpty;
    if (lastBarEmpty !== isEmpty) {
      lastBarEmpty = isEmpty;
      bar.setAttribute('data-empty', isEmpty ? '1' : '0');
      dirtyLayout = true;
    }

    if (lastMarkedTitlebar && (lastMarkedTitlebar !== tb || isEmpty)) {
      try { lastMarkedTitlebar.removeAttribute('data-ag-pt-active'); } catch {}
      lastMarkedTitlebar = null;
    }
    if (tb && !isEmpty && lastMarkedTitlebar !== tb) {
      tb.setAttribute('data-ag-pt-active', '1');
      lastMarkedTitlebar = tb;
    }

    const track = cachedTrack || bar.querySelector('.ag-pt-track');
    const actions = cachedActions || bar.querySelector('.ag-pt-actions');
    if (!track || !actions) return;

    if (isEmpty) {
      if (tabNodeMap.size > 0) {
        for (const rec of tabNodeMap.values()) rec.el.remove();
        tabNodeMap.clear();
      }
      while (track.firstChild) track.removeChild(track.firstChild);
      syncPinCurrentButton(actions, false);
      if (lastLeftInsetPx !== null) {
        lastLeftInsetPx = null;
        bar.style?.removeProperty?.('--ag-pt-left-inset');
      }
      if (lastRightInsetPx !== null) {
        lastRightInsetPx = null;
      }
      bar.style?.removeProperty?.('--ag-pt-right-inset');
      lastRenderedOrderKey = '';
      lastTrackOverflow = false;
      if (lastFadeLeft !== '0') {
        lastFadeLeft = '0';
        cachedTrackWrap?.setAttribute('data-fade-left', '0');
      }
      if (lastFadeRight !== '0') {
        lastFadeRight = '0';
        cachedTrackWrap?.setAttribute('data-fade-right', '0');
      }
      dirtyLayout = false;
      return;
    }

    const statusMap = dirtyStatus ? computeTabStatuses(tabs, activeId) : null;
    dirtyStatus = false;

    // Remove closed/unpinned tabs from keyed DOM map
    for (const [id, rec] of tabNodeMap.entries()) {
      if (!displayIdSet.has(id)) {
        rec.el.remove();
        tabNodeMap.delete(id);
        dirtyLayout = true;
      }
    }

    let orderKey = '';
    let structureOrWidthChanged = false;
    for (let i = 0; i < displayTabs.length; i += 1) {
      const tab = displayTabs[i];
      if (i > 0) orderKey += ',';
      orderKey += tab.id;

      const isActive = Boolean(activeId && tab.id === activeId);
      const isDraft = tab.id === DRAFT_TAB_ID;
      let rec = tabNodeMap.get(tab.id);
      if (!rec) {
        const st = (!isDraft && statusMap) ? (statusMap.get(tab.id) || 'idle') : 'idle';
        rec = createTabRecord(tab, isActive, st);
        tabNodeMap.set(tab.id, rec);
        structureOrWidthChanged = true;
      } else {
        applyActiveStateToTabNode(rec, isActive);
        if (!isDraft) {
          let tipDirty = false;
          if (statusMap) {
            const nextStatus = statusMap.get(tab.id) || 'idle';
            if (rec.status !== nextStatus) {
              rec.status = nextStatus;
              rec.dot.setAttribute('data-status', nextStatus);
              tipDirty = true;
            }
          }
          if (rec.title !== tab.title) {
            rec.title = tab.title;
            rec.label.textContent = tab.title;
            rec.closeBtn.setAttribute('aria-label', `Unpin ${tab.title}`);
            tipDirty = true;
            structureOrWidthChanged = true;
          }
          if (rec.project !== tab.project) {
            rec.project = tab.project;
            tipDirty = true;
          }
          if (tipDirty) {
            rec.el.setAttribute('title', formatTabTooltip(rec.title, rec.project, rec.status));
          }
        }
      }
    }

    // Only touch track child ordering when order/membership changed
    if (orderKey !== lastRenderedOrderKey || track.children.length !== displayTabs.length) {
      for (let i = 0; i < displayTabs.length; i += 1) {
        const rec = tabNodeMap.get(displayTabs[i].id);
        if (!rec) continue;
        const curChild = track.children[i] || null;
        if (curChild !== rec.el) {
          track.insertBefore(rec.el, curChild);
        }
      }
      lastRenderedOrderKey = orderKey;
      structureOrWidthChanged = true;
    }

    const activeChanged = lastActiveId !== activeId;
    lastActiveId = activeId;

    const showPinCurrent = Boolean(activeId) && activeId !== DRAFT_TAB_ID && !cachedPinnedSet.has(activeId);
    const hadPinBtn = Boolean(cachedPinCurrentBtn && cachedPinCurrentBtn.parentNode === actions);
    syncPinCurrentButton(actions, showPinCurrent);
    if (hadPinBtn !== showPinCurrent) {
      structureOrWidthChanged = true;
    }

    if (structureOrWidthChanged) {
      dirtyLayout = true;
    }
    if (activeChanged && activeId && displayIdSet.has(activeId) && (lastTrackOverflow || structureOrWidthChanged)) {
      pendingScrollActive = true;
    }

    if (dirtyLayout || pendingScrollActive) {
      if (syncLayoutNow || becameNonEmpty || justMounted) {
        flushLayoutMetrics();
      } else {
        scheduleLayoutMetrics();
      }
    }
  };

  const renderNow = (syncLayoutNow = false) => {
    if (!enabled || destroyed) return;
    const t0 = perfNow();
    maybePromoteDraftTab(getActiveConversationId());
    const activeId = resolveDisplayActiveId();
    if (activeId && activeId !== DRAFT_TAB_ID) unreadDoneSet.delete(activeId);

    let tabs = readTabs();
    if (dirtyBar) {
      tabs = syncTitleMetadataIfChanged(tabs, activeId);
    }

    if (dirtySidebar) {
      dirtySidebar = false;
      decorateSidebarRows();
    }

    if (dirtyBar || dirtyStatus || dirtyLayout) {
      dirtyBar = false;
      renderBar(tabs, activeId, syncLayoutNow);
    }

    wasOnNewConversationRoute = isOnNewConversationRoute();
    lastUrl = String(locOf()?.href || '');
    recordSpan('pinnedTabs.render', t0);
  };

  const scheduleRender = (withSettle = false) => {
    if (!enabled || destroyed) return;
    if (!syncRafId && !syncTimeoutId) {
      const raf = typeof G.requestAnimationFrame === 'function' ? G.requestAnimationFrame : null;
      let ran = false;
      const run = () => {
        ran = true;
        syncRafId = 0;
        syncTimeoutId = 0;
        renderNow(false);
      };
      if (raf) {
        const id = raf(run);
        if (!ran) syncRafId = id;
      } else {
        const id = setTimeout(run, 16);
        if (!ran) syncTimeoutId = id;
      }
    }

    if (withSettle) {
      if (settleTimerId) clearTimeout(settleTimerId);
      let ranSettle = false;
      const sid = setTimeout(() => {
        ranSettle = true;
        settleTimerId = 0;
        if (enabled && !destroyed) {
          dirtyLayout = true;
          scheduleLayoutMetrics();
        }
      }, 320);
      if (!ranSettle) settleTimerId = sid;
    }
  };

  const onKeyDown = (ev) => {
    if (!enabled || destroyed || !ev || ev.defaultPrevented) return;
    if (!ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
    let digit = 0;
    if (ev.key >= '1' && ev.key <= '9') {
      digit = Number(ev.key);
    } else {
      const m = /^Digit([1-9])$/.exec(String(ev.code || ''));
      if (m) digit = Number(m[1]);
    }
    if (digit < 1 || digit > 9) return;
    const tabs = readTabs();
    if (digit <= tabs.length) {
      ev.preventDefault();
      lastExplicitConvNavAt = Date.now();
      navigateToConversation(tabs[digit - 1].id);
      return;
    }
    if (draftTabOpen && digit === tabs.length + 1) {
      ev.preventDefault();
      openNewConversationTab();
    }
  };

  const onStorage = (ev) => {
    if (!enabled || destroyed) return;
    if (!ev || ev.key === null || ev.key === STORAGE_KEY) {
      invalidateTabCache();
      dirtyBar = true;
      dirtySidebar = true;
      dirtyStatus = true;
      dirtyLayout = true;
      scheduleRender(false);
    }
  };

  const onRouteEvent = () => {
    if (!enabled || destroyed) return;
    dirtyBar = true;
    dirtyStatus = true;
    dirtyLayout = true;
    scheduleRender(true);
  };

  const onDocClick = (ev) => {
    if (!enabled || destroyed) return;
    const t = ev?.target;
    if (t?.closest?.('[data-testid="sidebar-toggle"], [data-testid="toggle-aux-sidebar"]')) {
      dirtyLayout = true;
      scheduleRender(true);
    }
    if (t?.closest?.('[data-testid="conversation-row-sidebar"]') && !t?.closest?.('.ag-pt-star-btn')) {
      lastExplicitConvNavAt = Date.now();
    }
  };

  const onResize = () => {
    if (!enabled || destroyed) return;
    dirtyLayout = true;
    scheduleLayoutMetrics();
  };

  const isOwnedElFast = (n) => {
    if (!n || n.nodeType !== 1) return false;
    if (n === cachedBar || (cachedBar && cachedBar.contains?.(n))) return true;
    if (n.getAttribute?.('data-ag-owned') === '1') return true;
    if (n.classList?.contains?.('ag-pt-star-btn')) return true;
    return false;
  };

  const isOwnedMutation = (mut) => {
    if (isOwnedElFast(mut.target)) return true;
    const added = mut.addedNodes;
    const removed = mut.removedNodes;
    const aLen = added?.length || 0;
    const rLen = removed?.length || 0;
    if (!aLen && !rLen) return false;
    for (let i = 0; i < aLen; i += 1) {
      if (!isOwnedElFast(added[i])) return false;
    }
    for (let i = 0; i < rLen; i += 1) {
      if (!isOwnedElFast(removed[i])) return false;
    }
    return true;
  };

  const attachObservers = () => {
    const D = docOf();
    const W = winOf();
    if (!D) return;

    if (!docObserver && typeof G.MutationObserver === 'function' && D.body) {
      docObserver = new G.MutationObserver((muts) => {
        if (!enabled || destroyed) return;
        const curHref = String(locOf()?.href || '');
        const routeChanged = curHref !== lastUrl;
        let needRender = false;
        let needSettle = false;

        if (routeChanged) {
          dirtyBar = true;
          dirtyStatus = true;
          dirtyLayout = true;
          needSettle = true;
          needRender = true;
        }

        if ((observedHostEl && observedHostEl.isConnected === false) ||
            (observedOverlayEl && observedOverlayEl.isConnected === false) ||
            (observedRightOverlayEl && observedRightOverlayEl.isConnected === false)) {
          dirtyLayout = true;
          needSettle = true;
          needRender = true;
        }

        const cv = cachedConvView && cachedConvView.isConnected !== false ? cachedConvView : null;
        const sb = cachedSidebarSplit && cachedSidebarSplit.isConnected !== false ? cachedSidebarSplit : null;

        for (let i = 0; i < muts.length; i += 1) {
          const mut = muts[i];
          if (mut.type === 'attributes') {
            const attr = mut.attributeName;
            if (attr === 'data-cascade-id') {
              dirtyBar = true;
              dirtyStatus = true;
              dirtyLayout = true;
              needSettle = true;
              needRender = true;
            } else if (attr === 'data-ag-cs-sidebar-collapsed') {
              dirtyLayout = true;
              needSettle = true;
              needRender = true;
            } else if (attr === 'data-ag-cs-row-running') {
              dirtyStatus = true;
              needRender = true;
            }
            continue;
          }

          // childList mutation
          if (isOwnedMutation(mut)) continue;

          const target = mut.target;
          // Fast-path: ignore all streaming/chat content mutations inside conversation-view
          if (cv && (target === cv || cv.contains?.(target))) {
            continue;
          }

          // Check sidebar mutations
          if (sb && (target === sb || sb.contains?.(target))) {
            dirtySidebar = true;
            needRender = true;
            continue;
          }

          // Check if titlebar/bar became detached or a new conversation-view / sidebar mounted
          if (!cachedTitlebar || cachedTitlebar.isConnected === false || !cachedBar || cachedBar.isConnected === false) {
            cachedTitlebar = null;
            dirtyBar = true;
            dirtyLayout = true;
            needSettle = true;
            needRender = true;
            continue;
          }

          if (mut.addedNodes && mut.addedNodes.length) {
            for (let j = 0; j < mut.addedNodes.length; j += 1) {
              const n = mut.addedNodes[j];
              if (!n || n.nodeType !== 1) continue;
              const tid = n.getAttribute?.('data-testid') || '';
              if (tid === 'conversation-row-sidebar' || tid === 'sidebar-split') {
                if (tid === 'sidebar-split') cachedSidebarSplit = n;
                dirtySidebar = true;
                needRender = true;
                break;
              }
              if (tid === 'conversation-view' || tid === 'home-greeting') {
                cachedConvView = tid === 'conversation-view' ? n : null;
                dirtyBar = true;
                dirtyStatus = true;
                dirtyLayout = true;
                needSettle = true;
                needRender = true;
                break;
              }
              if (tid === 'toggle-aux-sidebar') {
                dirtyLayout = true;
                needSettle = true;
                needRender = true;
                break;
              }
              if (n.querySelector) {
                if (!sb && n.querySelector('[data-testid="conversation-row-sidebar"]')) {
                  dirtySidebar = true;
                  needRender = true;
                  break;
                }
                if (n.querySelector('[data-testid="conversation-view"], [data-testid="home-greeting"]')) {
                  cachedConvView = null;
                  dirtyBar = true;
                  dirtyStatus = true;
                  dirtyLayout = true;
                  needSettle = true;
                  needRender = true;
                  break;
                }
                if (n.querySelector('[data-testid="toggle-aux-sidebar"]')) {
                  dirtyLayout = true;
                  needSettle = true;
                  needRender = true;
                  break;
                }
              }
            }
          }
        }

        if (needRender) {
          scheduleRender(needSettle);
        }
      });
      try {
        docObserver.observe(D.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['data-cascade-id', 'data-ag-cs-row-running', 'data-ag-cs-sidebar-collapsed'],
        });
      } catch {
        try { docObserver.observe(D.body, { childList: true, subtree: true }); } catch {}
      }
    }

    if (!resizeObserver && typeof G.ResizeObserver === 'function') {
      resizeObserver = new G.ResizeObserver(() => {
        if (!enabled || destroyed) return;
        dirtyLayout = true;
        scheduleLayoutMetrics();
      });
    }

    if (!listenersBound && W && typeof W.addEventListener === 'function') {
      listenersBound = true;
      W.addEventListener('keydown', onKeyDown, true);
      W.addEventListener('storage', onStorage);
      W.addEventListener('popstate', onRouteEvent);
      W.addEventListener('resize', onResize, { passive: true });
      D.addEventListener?.('click', onDocClick, true);
    }

    if (!statusTimer) {
      statusTimer = setInterval(() => {
        if (!enabled || destroyed || D.hidden) return;
        const curHref = String(locOf()?.href || '');
        if (curHref !== lastUrl) {
          dirtyBar = true;
          dirtyStatus = true;
          dirtyLayout = true;
          renderNow(false);
          return;
        }
        const tabs = readTabs();
        if (!tabs.length && !draftTabOpen) return;
        if ((observedHostEl && observedHostEl.isConnected === false) ||
            (observedOverlayEl && observedOverlayEl.isConnected === false) ||
            (observedRightOverlayEl && observedRightOverlayEl.isConnected === false)) {
          dirtyLayout = true;
          scheduleLayoutMetrics();
        }
        if (tabs.length) {
          patchTabStatusesOnly(tabs, resolveDisplayActiveId());
        }
      }, 2000);
    }
  };

  const cleanupDomAndObservers = () => {
    if (syncRafId && typeof G.cancelAnimationFrame === 'function') {
      try { G.cancelAnimationFrame(syncRafId); } catch {}
    }
    syncRafId = 0;
    if (layoutRafId && typeof G.cancelAnimationFrame === 'function') {
      try { G.cancelAnimationFrame(layoutRafId); } catch {}
    }
    layoutRafId = 0;
    if (syncTimeoutId) {
      try { clearTimeout(syncTimeoutId); } catch {}
    }
    syncTimeoutId = 0;
    if (settleTimerId) {
      try { clearTimeout(settleTimerId); } catch {}
    }
    settleTimerId = 0;
    if (statusTimer) {
      try { clearInterval(statusTimer); } catch {}
    }
    statusTimer = null;

    try { docObserver?.disconnect?.(); } catch {}
    docObserver = null;
    try { resizeObserver?.disconnect?.(); } catch {}
    resizeObserver = null;
    observedHostEl = null;
    observedOverlayEl = null;
    observedRightOverlayEl = null;

    const D = docOf();
    const W = winOf();
    if (listenersBound && W && typeof W.removeEventListener === 'function') {
      W.removeEventListener('keydown', onKeyDown, true);
      W.removeEventListener('storage', onStorage);
      W.removeEventListener('popstate', onRouteEvent);
      W.removeEventListener('resize', onResize);
      D?.removeEventListener?.('click', onDocClick, true);
      listenersBound = false;
    }

    if (D) {
      try { D.getElementById?.(BAR_ID)?.remove?.(); } catch {}
      try { D.querySelectorAll?.('.ag-pt-star-btn').forEach((n) => n.remove()); } catch {}
      try { D.querySelectorAll?.('[data-ag-pt-active]').forEach((n) => n.removeAttribute('data-ag-pt-active')); } catch {}
      try {
        D.querySelectorAll?.('[data-ag-pt-has-star],[data-ag-pt-has-status],[data-ag-pt-has-actions]').forEach((n) => {
          n.removeAttribute('data-ag-pt-has-star');
          n.removeAttribute('data-ag-pt-has-status');
          n.removeAttribute('data-ag-pt-has-actions');
        });
      } catch {}
    }
    tabNodeMap.clear();
    cachedBar = null;
    cachedTrackWrap = null;
    cachedTrack = null;
    cachedNewTabBtn = null;
    cachedActions = null;
    cachedPinCurrentBtn = null;
    cachedTitlebar = null;
    lastMarkedTitlebar = null;
    cachedConvView = null;
    cachedSidebarSplit = null;
    lastActiveId = '';
    lastRenderedOrderKey = '';
    lastBarEmpty = null;
    lastLeftInsetPx = null;
    lastRightInsetPx = null;
    lastFadeLeft = '';
    lastFadeRight = '';
    lastTrackOverflow = false;
    draftTabOpen = false;
    draftKnownIds = null;
    wasOnNewConversationRoute = false;
    lastExplicitConvNavAt = 0;
    pendingTargetId = '';
    pendingFromId = '';
    pendingTargetUntil = 0;
    lastPreloadedId = '';
    lastPreloadedAt = 0;
    dragFromId = '';
  };

  const sync = (cfg) => {
    const wantOn = !cfg || cfg.pinnedTabs !== 'off';
    if (!wantOn) {
      enabled = false;
      cleanupDomAndObservers();
      return;
    }
    destroyed = false;
    enabled = true;
    invalidateTabCache();
    dirtyBar = true;
    dirtySidebar = true;
    dirtyStatus = true;
    dirtyLayout = true;
    attachObservers();
    renderNow(true);
  };

  const refresh = () => {
    if (!enabled || destroyed) return;
    invalidateTabCache();
    dirtyBar = true;
    dirtySidebar = true;
    dirtyStatus = true;
    dirtyLayout = true;
    renderNow(true);
  };

  const destroy = () => {
    destroyed = true;
    enabled = false;
    cleanupDomAndObservers();
    invalidateTabCache();
    runningSet.clear();
    unreadDoneSet.clear();
    cachedStore = null;
    cachedRouter = null;
  };

  const getDebugState = () => {
    const D = docOf();
    const bar = (cachedBar && cachedBar.isConnected !== false) ? cachedBar : (D?.getElementById?.(BAR_ID) || null);
    return {
      enabled,
      destroyed,
      scopeKey: getScopeKey(),
      tabsCount: readTabs().length,
      activeId: getActiveConversationId(),
      barMounted: Boolean(bar && bar.isConnected !== false),
      barEmpty: bar ? bar.getAttribute('data-empty') === '1' : true,
      leftInset: bar?.style?.getPropertyValue?.('--ag-pt-left-inset') || '',
      rightInset: bar?.style?.getPropertyValue?.('--ag-pt-right-inset') || '',
      draftTabOpen,
    };
  };

  const api = {
    sync,
    refresh,
    destroy,
    getTabs,
    isPinned,
    pinTab,
    unpinTab,
    togglePin,
    reorderTab,
    getActiveConversationId,
    navigateToConversation,
    openNewConversationTab,
    getStorageKey: getStoreKey,
    getDebugState,
  };

  G.__agPrismPinnedTabs = api;
  const W = winOf();
  if (W && W !== G) W.__agPrismPinnedTabs = api;
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this);
