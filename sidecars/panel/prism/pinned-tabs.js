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
  const EFF_TAB_ID = '__usage-efficiency__';
  const COMPARE_EVENT = 'ag-usage:efficiency-compare-change';
  const MAX_TABS = 24;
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

  let docObserver = null;
  let resizeObserver = null;
  let observedHostEl = null;
  let observedOverlayEl = null;
  let statusTimer = null;
  let syncRafId = 0;
  let syncTimeoutId = 0;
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

  const getScopeKey = () => {
    try {
      const host = String(locOf()?.host || '').trim();
      return host || 'local';
    } catch {
      return 'local';
    }
  };

  const getStoreKey = () => STORAGE_KEY;

  const findFiber = (el) => {
    if (!el || typeof el !== 'object') return null;
    try {
      const keys = Object.keys(el);
      for (let i = 0; i < keys.length; i += 1) {
        if (keys[i].startsWith('__reactFiber$')) return el[keys[i]];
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
    if (!id) return null;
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

  const readTabs = () => {
    const data = readAllStorage();
    const rawList = data.scopes[getScopeKey()];
    if (!Array.isArray(rawList)) return [];
    const seen = new Set();
    const out = [];
    for (const item of rawList) {
      const clean = sanitizeTab(item);
      if (!clean || seen.has(clean.id)) continue;
      seen.add(clean.id);
      out.push(clean);
      if (out.length >= MAX_TABS) break;
    }
    return out;
  };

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
    if (ls && typeof ls.setItem === 'function') {
      try {
        const data = readAllStorage();
        data.scopes[getScopeKey()] = cleaned;
        ls.setItem(STORAGE_KEY, JSON.stringify(data));
      } catch {}
    }
    return cleaned;
  };

  const getTabs = () => readTabs();
  const isPinned = (id) => {
    const key = String(id || '').trim();
    return Boolean(key) && readTabs().some((t) => t.id === key);
  };

  const getActiveConversationId = () => {
    const D = docOf();
    const cv = D?.querySelector?.('[data-testid="conversation-view"]');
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

  const findHostTitlebar = () => {
    const D = docOf();
    if (!D || typeof D.querySelector !== 'function') return null;
    const tb = D.querySelector('[class*="@container/titlebar"]');
    if (!tb) return null;
    if (typeof tb.getBoundingClientRect === 'function') {
      const r = tb.getBoundingClientRect();
      if (r && r.width === 0 && r.height === 0) return null;
    }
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
    const project = rawUri ? decodeURIComponent(rawUri.split(/[\\/]/).filter(Boolean).pop() || '') : '';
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

  const extractRowProject = (row) => {
    if (!row) return '';
    let cur = row.parentElement;
    for (let depth = 0; cur && depth < 5; cur = cur.parentElement, depth += 1) {
      const header = cur.querySelector?.('[data-testid="project-header"]');
      if (header && !header.contains(row)) {
        return String(header.textContent || '').replace(/\s+/g, ' ').trim();
      }
    }
    const prev = row.previousElementSibling;
    if (prev && prev.getAttribute?.('data-testid') === 'project-header') {
      return String(prev.textContent || '').replace(/\s+/g, ' ').trim();
    }
    return '';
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
    const hrefSelf = String(row.getAttribute?.('href') || '');
    const mSelf = hrefSelf.match(PATH_UUID_RE);
    if (mSelf) return mSelf[1];

    const link = row.querySelector?.('a[href*="/c/"]');
    const mLink = String(link?.getAttribute?.('href') || '').match(PATH_UUID_RE);
    if (mLink) return mLink[1];

    for (const attr of ['data-cascade-id', 'data-conversation-id', 'data-ag-pt-row-id']) {
      const val = String(row.getAttribute?.(attr) || '').trim();
      if (UUID_RE.test(val)) return val.match(UUID_RE)[1];
    }

    for (let f = findFiber(row), d = 0; f && d < 14; f = f.return, d += 1) {
      const p = f.memoizedProps;
      if (!p || typeof p !== 'object') continue;
      for (const key of ['cascadeId', 'conversationId', 'id']) {
        const v = p[key];
        if (typeof v === 'string' && UUID_RE.test(v)) return v.match(UUID_RE)[1];
      }
      for (const nestedKey of ['conversation', 'item', 'summary', 'trajectory']) {
        const obj = p[nestedKey];
        if (!obj || typeof obj !== 'object') continue;
        for (const key of ['cascadeId', 'conversationId', 'id']) {
          const v = obj[key];
          if (typeof v === 'string' && UUID_RE.test(v)) return v.match(UUID_RE)[1];
        }
      }
    }

    const rowTitle = extractRowTitle(row);
    const sums = getSummariesMap();
    if (sums && rowTitle) {
      for (const [cid, entry] of Object.entries(sums)) {
        const sum = entry?.summary || entry;
        const st = String(sum?.title || sum?.name || '').replace(/\s+/g, ' ').trim();
        if (st && st === rowTitle) return cid;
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

    const rowRunningById = new Map();
    if (D && typeof D.querySelectorAll === 'function') {
      for (const row of D.querySelectorAll('[data-testid="conversation-row-sidebar"]')) {
        const cid = row.dataset?.agPtRowId || extractRowConversationId(row);
        if (!cid) continue;
        const isRowRun =
          row.getAttribute?.('data-ag-cs-row-running') === '1' ||
          Boolean(row.querySelector?.('[data-testid="status-loading-spinner"]'));
        if (isRowRun) rowRunningById.set(cid, true);
      }
    }

    for (const tab of tabs) {
      const id = tab.id;
      const entry = sums ? sums[id] : null;
      const sum = entry?.summary || entry || null;

      let waiting = isSummaryWaiting(sum);
      let running = isSummaryRunning(sum) || rowRunningById.get(id) === true;

      if (id === activeId && D) {
        const cv = D.querySelector?.('[data-testid="conversation-view"]');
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
    if (kind === 'trend') {
      svg.setAttribute('width', '13');
      svg.setAttribute('height', '13');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '1.5');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      const p1 = D.createElementNS(SVG_NS, 'path');
      p1.setAttribute('d', 'M2 11.5l3.8-4.2 3 2.5 5.2-5.3');
      const p2 = D.createElementNS(SVG_NS, 'path');
      p2.setAttribute('d', 'M10.8 4.5H14v3.2');
      svg.appendChild(p1);
      svg.appendChild(p2);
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

  const buildNavHref = (id) => {
    const targetPath = `/c/${encodeURIComponent(id)}`;
    const loc = locOf();
    const curSearch = String(loc?.search || '');
    if (!curSearch) return targetPath;
    try {
      const sp = new URLSearchParams(curSearch);
      const keep = new URLSearchParams();
      if (sp.has('useWebSocket')) keep.set('useWebSocket', sp.get('useWebSocket'));
      if (sp.has('tab')) keep.set('tab', sp.get('tab'));
      const qs = keep.toString();
      return qs ? `${targetPath}?${qs}` : targetPath;
    } catch {
      return targetPath;
    }
  };

  const getEffCompareBridge = () => G.__agPrismEfficiencyCompare || winOf().__agPrismEfficiencyCompare || null;

  const navigateToConversation = (id) => {
    const cid = String(id || '').trim();
    if (!cid) return false;
    getEffCompareBridge()?.deactivateTab?.();
    unreadDoneSet.delete(cid);

    const D = docOf();
    const router = getHostRouter();
    if (router && typeof router.navigate === 'function') {
      try {
        const loc = locOf();
        const curSearch = String(loc?.search || '');
        let nextSearch;
        if (curSearch) {
          const sp = new URLSearchParams(curSearch);
          const obj = {};
          if (sp.has('useWebSocket')) obj.useWebSocket = sp.get('useWebSocket') === 'true' ? true : sp.get('useWebSocket') === 'false' ? false : sp.get('useWebSocket');
          if (sp.has('tab')) obj.tab = sp.get('tab');
          nextSearch = obj;
        }
        router.navigate(nextSearch ? { to: `/c/${cid}`, search: nextSearch } : { to: `/c/${cid}` });
        scheduleRender();
        return true;
      } catch {}
    }

    if (D && typeof D.querySelectorAll === 'function') {
      for (const row of D.querySelectorAll('[data-testid="conversation-row-sidebar"]')) {
        if (extractRowConversationId(row) === cid && typeof row.click === 'function') {
          row.click();
          scheduleRender();
          return true;
        }
      }
    }

    const W = winOf();
    const href = buildNavHref(cid);
    if (W?.history && typeof W.history.pushState === 'function') {
      try {
        W.history.pushState(null, '', href);
        if (typeof PopStateEvent === 'function' && typeof W.dispatchEvent === 'function') {
          W.dispatchEvent(new PopStateEvent('popstate', { state: null }));
        }
        scheduleRender();
        return true;
      } catch {}
    }
    return false;
  };

  const syncTitleMetadataIfChanged = (tabs, activeId) => {
    if (!activeId) return tabs;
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
      scheduleRender();
      return saved;
    }
    const next = cur.length >= MAX_TABS ? [...cur.slice(1), clean] : [...cur, clean];
    const saved = writeTabs(next);
    scheduleRender();
    return saved;
  };

  const unpinTab = (id) => {
    const cid = String(id || '').trim();
    if (!cid) return readTabs();
    unreadDoneSet.delete(cid);
    runningSet.delete(cid);
    const next = readTabs().filter((t) => t.id !== cid);
    const saved = writeTabs(next);
    scheduleRender();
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
    scheduleRender();
    return saved;
  };

  const updateScrollFades = (bar) => {
    if (!bar) return;
    const wrap = bar.querySelector?.('.ag-pt-track-wrap');
    const track = bar.querySelector?.('.ag-pt-track');
    if (!wrap || !track) return;
    const overflow = track.scrollWidth - track.clientWidth > 2;
    const fadeLeft = overflow && track.scrollLeft > 2;
    const fadeRight = overflow && track.scrollLeft + track.clientWidth < track.scrollWidth - 2;
    wrap.setAttribute('data-fade-left', fadeLeft ? '1' : '0');
    wrap.setAttribute('data-fade-right', fadeRight ? '1' : '0');
  };

  const updateLeftControlsInset = (bar) => {
    if (!bar) return;
    const D = docOf();
    const host = bar.parentElement;
    if (!D || !host || typeof host.getBoundingClientRect !== 'function') return;
    const sbToggle = D.querySelector?.('[data-testid="sidebar-toggle"]');
    const overlay = sbToggle?.closest?.('div.absolute.left-0.top-0') || D.querySelector?.('div.absolute.left-0.top-0');
    if (!overlay || typeof overlay.getBoundingClientRect !== 'function') {
      bar.style?.removeProperty?.('--ag-pt-left-inset');
      return;
    }
    const hostRect = host.getBoundingClientRect();
    const ovRect = overlay.getBoundingClientRect();
    if (!hostRect || !ovRect || ovRect.width <= 0) {
      bar.style?.removeProperty?.('--ag-pt-left-inset');
      return;
    }
    const overlap = Math.max(0, Math.ceil(ovRect.right - hostRect.left));
    bar.style?.setProperty?.('--ag-pt-left-inset', `${overlap}px`);

    if (resizeObserver && typeof resizeObserver.observe === 'function') {
      if (observedHostEl !== host) {
        try { if (observedHostEl) resizeObserver.unobserve?.(observedHostEl); } catch {}
        observedHostEl = host;
        try { resizeObserver.observe(host); } catch {}
      }
      if (observedOverlayEl !== overlay) {
        try { if (observedOverlayEl) resizeObserver.unobserve?.(observedOverlayEl); } catch {}
        observedOverlayEl = overlay;
        try { resizeObserver.observe(overlay); } catch {}
      }
    }
  };

  const clearDragMarks = (bar) => {
    if (!bar || typeof bar.querySelectorAll !== 'function') return;
    for (const el of bar.querySelectorAll('.ag-pt-tab[data-drag-over]')) {
      el.removeAttribute('data-drag-over');
    }
  };

  const createTabElement = (tab, index, tabsCount, activeId, statusMap, bar) => {
    const D = docOf();
    const isEffTab = tab.kind === 'efficiency' || tab.id === EFF_TAB_ID;
    const isActive = Boolean(activeId && tab.id === activeId);
    const status = isEffTab ? 'done' : statusMap.get(tab.id) || 'idle';
    const statusText = STATUS_LABELS[status] || STATUS_LABELS.idle;

    const el = D.createElement('div');
    el.className = 'ag-pt-tab';
    el.setAttribute('role', 'tab');
    el.setAttribute('tabindex', isActive ? '0' : '-1');
    el.setAttribute('aria-selected', isActive ? 'true' : 'false');
    el.setAttribute('data-ag-owned', '1');
    el.setAttribute('data-tab-id', tab.id);
    el.setAttribute('data-active', isActive ? '1' : '0');
    if (isEffTab) {
      el.setAttribute('data-eff-tab', '1');
      el.setAttribute('draggable', 'false');
      el.setAttribute('title', 'Usage efficiency — Compare conversation quota efficiency');
    } else {
      el.setAttribute('draggable', 'true');
      el.setAttribute(
        'title',
        `${tab.project ? `${tab.project} / ` : ''}${tab.title} — ${statusText}`
      );
    }

    if (isEffTab) {
      const iconWrap = D.createElement('span');
      iconWrap.className = 'ag-pt-eff-icon';
      iconWrap.setAttribute('aria-hidden', 'true');
      const trSvg = makeSvgIcon('trend');
      if (trSvg) iconWrap.appendChild(trSvg);
      el.appendChild(iconWrap);
    } else {
      const dot = D.createElement('span');
      dot.className = 'ag-pt-dot';
      dot.setAttribute('data-status', status);
      dot.setAttribute('aria-hidden', 'true');
      el.appendChild(dot);
    }

    const label = D.createElement('span');
    label.className = 'ag-pt-label';
    label.textContent = tab.title;
    el.appendChild(label);

    if (isEffTab && Number(tab.totalCount || 0) > 0) {
      const countBadge = D.createElement('span');
      countBadge.className = 'ag-pt-eff-count';
      countBadge.textContent = `(${Number(tab.activeCount ?? tab.totalCount)})`;
      el.appendChild(countBadge);
    }

    const closeBtn = D.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'ag-pt-close';
    closeBtn.setAttribute('data-ag-owned', '1');
    closeBtn.setAttribute('aria-label', isEffTab ? 'Close Usage efficiency tab' : `Unpin ${tab.title}`);
    closeBtn.setAttribute('title', isEffTab ? 'Close tab' : 'Unpin tab');
    const closeSvg = makeSvgIcon('close');
    if (closeSvg) closeBtn.appendChild(closeSvg);
    else closeBtn.textContent = '×';

    const closeThisTab = () => {
      if (isEffTab) getEffCompareBridge()?.closeTab?.();
      else unpinTab(tab.id);
    };

    closeBtn.addEventListener('mousedown', (ev) => {
      ev.stopPropagation();
    });
    closeBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      closeThisTab();
    });
    el.appendChild(closeBtn);

    el.addEventListener('mousedown', (ev) => {
      if (ev.button === 1) ev.preventDefault();
    });
    el.addEventListener('auxclick', (ev) => {
      if (ev.button === 1) {
        ev.preventDefault();
        ev.stopPropagation();
        closeThisTab();
      }
    });
    el.addEventListener('click', (ev) => {
      if (ev.button !== 0) return;
      if (ev.target && ev.target.closest?.('.ag-pt-close')) return;
      if (isEffTab) getEffCompareBridge()?.activateTab?.();
      else navigateToConversation(tab.id);
    });
    el.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        if (isEffTab) getEffCompareBridge()?.activateTab?.();
        else navigateToConversation(tab.id);
      } else if (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft') {
        const tabsNow = bar.querySelectorAll('.ag-pt-tab');
        if (!tabsNow.length) return;
        const nextIdx = (index + (ev.key === 'ArrowRight' ? 1 : -1) + tabsCount) % tabsCount;
        const target = tabsNow[nextIdx];
        target?.focus?.();
      }
    });

    if (!isEffTab) {
      el.addEventListener('dragstart', (ev) => {
        dragFromId = tab.id;
        el.setAttribute('data-dragging', '1');
        if (ev.dataTransfer) {
          try {
            ev.dataTransfer.effectAllowed = 'move';
            ev.dataTransfer.setData('text/plain', tab.id);
          } catch {}
        }
      });
      el.addEventListener('dragover', (ev) => {
        if (!dragFromId || dragFromId === tab.id) return;
        ev.preventDefault();
        if (ev.dataTransfer) {
          try { ev.dataTransfer.dropEffect = 'move'; } catch {}
        }
        const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
        const side = rect && ev.clientX >= rect.left + rect.width / 2 ? 'after' : 'before';
        clearDragMarks(bar);
        el.setAttribute('data-drag-over', side);
      });
      el.addEventListener('dragleave', () => {
        el.removeAttribute('data-drag-over');
      });
      el.addEventListener('drop', (ev) => {
        ev.preventDefault();
        const side = el.getAttribute('data-drag-over') || 'before';
        clearDragMarks(bar);
        const fromId = dragFromId;
        dragFromId = '';
        if (!fromId || fromId === tab.id) return;
        const cur = readTabs();
        const fromIdx = cur.findIndex((t) => t.id === fromId);
        const targetIdx = cur.findIndex((t) => t.id === tab.id);
        if (fromIdx < 0 || targetIdx < 0) return;
        let toIdx = side === 'after' ? targetIdx + 1 : targetIdx;
        if (fromIdx < toIdx) toIdx -= 1;
        reorderTab(fromIdx, toIdx);
      });
      el.addEventListener('dragend', () => {
        dragFromId = '';
        el.removeAttribute('data-dragging');
        clearDragMarks(bar);
      });
    }

    return el;
  };

  const ensureBarMounted = () => {
    const D = docOf();
    if (!D) return { bar: null, tb: null };
    const tb = findHostTitlebar();
    let bar = D.getElementById?.(BAR_ID) || null;
    if (!tb || !tb.parentElement || !tb.parentElement.parentElement) {
      return { bar, tb };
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
      trackWrap.setAttribute('data-fade-left', '0');
      trackWrap.setAttribute('data-fade-right', '0');

      const track = D.createElement('div');
      track.className = 'ag-pt-track';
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

      const actions = D.createElement('div');
      actions.className = 'ag-pt-actions';
      bar.appendChild(actions);
    }

    if (bar.parentElement !== hostCol || bar.nextElementSibling !== tbWrapper) {
      hostCol.insertBefore(bar, tbWrapper);
    }
    return { bar, tb };
  };

  const decorateSidebarRows = (tabs) => {
    const D = docOf();
    if (!D || typeof D.querySelectorAll !== 'function') return;
    const pinnedSet = new Set(tabs.map((t) => t.id));
    const rows = D.querySelectorAll('[data-testid="conversation-row-sidebar"]');
    for (const row of rows) {
      const cid = extractRowConversationId(row);
      if (!cid) continue;
      const title = extractRowTitle(row);
      const project = extractRowProject(row);
      if (row.dataset) row.dataset.agPtRowId = cid;

      let starBtn = row.querySelector?.('.ag-pt-star-btn');
      if (!starBtn) {
        starBtn = D.createElement('button');
        starBtn.type = 'button';
        starBtn.className = 'ag-pt-star-btn';
        starBtn.setAttribute('data-ag-owned', '1');
        starBtn.setAttribute('data-prism-ignore', '1');
        starBtn.addEventListener('mousedown', (ev) => {
          ev.stopPropagation();
        });
        starBtn.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          ev.stopImmediatePropagation?.();
          const btnRow = starBtn.closest?.('[data-testid="conversation-row-sidebar"]') || row;
          const idNow = btnRow?.dataset?.agPtRowId || extractRowConversationId(btnRow);
          if (!idNow) return;
          togglePin({
            id: idNow,
            title: extractRowTitle(btnRow),
            project: extractRowProject(btnRow),
          });
        });
        row.appendChild(starBtn);
      }

      const starred = pinnedSet.has(cid);
      const prevStarred = starBtn.getAttribute('data-starred');
      if (prevStarred !== (starred ? 'true' : 'false') || !starBtn.firstChild) {
        starBtn.setAttribute('data-starred', starred ? 'true' : 'false');
        starBtn.setAttribute('aria-pressed', starred ? 'true' : 'false');
        starBtn.setAttribute('aria-label', starred ? `Unpin ${title} from top bar` : `Pin ${title} to top bar`);
        starBtn.setAttribute('title', starred ? 'Unpin from top bar' : 'Pin to top bar');
        while (starBtn.firstChild) starBtn.removeChild(starBtn.firstChild);
        const icon = makeSvgIcon(starred ? 'star-filled' : 'star-outline');
        if (icon) starBtn.appendChild(icon);
        else starBtn.textContent = starred ? '★' : '☆';
      }
    }
  };

  const renderBar = (tabs, activeId) => {
    const D = docOf();
    const { bar, tb } = ensureBarMounted();
    if (!bar) return;

    const effState = getEffCompareBridge()?.getTabState?.() || { open: false, active: false, activeCount: 0, totalCount: 0 };
    const displayTabs = effState.open
      ? [
          ...tabs,
          {
            id: EFF_TAB_ID,
            kind: 'efficiency',
            title: 'Usage efficiency',
            project: '',
            activeCount: effState.activeCount,
            totalCount: effState.totalCount,
          },
        ]
      : tabs;
    const effectiveActiveId = effState.open && effState.active ? EFF_TAB_ID : activeId;

    const isEmpty = displayTabs.length === 0;
    bar.setAttribute('data-empty', isEmpty ? '1' : '0');

    if (D && typeof D.querySelectorAll === 'function') {
      for (const el of D.querySelectorAll('[data-ag-pt-active="1"]')) {
        if (el !== tb || isEmpty) el.removeAttribute('data-ag-pt-active');
      }
    }
    if (tb) {
      if (isEmpty) tb.removeAttribute('data-ag-pt-active');
      else tb.setAttribute('data-ag-pt-active', '1');
    }

    const track = bar.querySelector('.ag-pt-track');
    const actions = bar.querySelector('.ag-pt-actions');
    if (!track || !actions) return;

    if (isEmpty) {
      while (track.firstChild) track.removeChild(track.firstChild);
      while (actions.firstChild) actions.removeChild(actions.firstChild);
      bar.style?.removeProperty?.('--ag-pt-left-inset');
      updateScrollFades(bar);
      return;
    }

    updateLeftControlsInset(bar);

    const statusMap = computeTabStatuses(tabs, activeId);
    const activeTabIndex = displayTabs.findIndex((t) => t.id === effectiveActiveId);

    while (track.firstChild) track.removeChild(track.firstChild);
    for (let i = 0; i < displayTabs.length; i += 1) {
      track.appendChild(createTabElement(displayTabs[i], i, displayTabs.length, effectiveActiveId, statusMap, bar));
    }

    if (activeTabIndex >= 0 && lastActiveId !== effectiveActiveId) {
      const activeNode = track.children[activeTabIndex];
      try { activeNode?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); } catch {}
    }
    lastActiveId = effectiveActiveId;

    while (actions.firstChild) actions.removeChild(actions.firstChild);
    const showPinCurrent =
      Boolean(activeId) &&
      !(effState.open && effState.active) &&
      !tabs.some((t) => t.id === activeId);
    if (showPinCurrent) {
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
      actions.appendChild(pinBtn);
    }

    updateScrollFades(bar);
  };

  const renderNow = () => {
    if (!enabled || destroyed) return;
    const activeId = getActiveConversationId();
    if (activeId) unreadDoneSet.delete(activeId);
    let tabs = readTabs();
    tabs = syncTitleMetadataIfChanged(tabs, activeId);
    decorateSidebarRows(tabs);
    renderBar(tabs, activeId);
    lastUrl = String(locOf()?.href || '');
  };

  const scheduleRender = (withSettle = false) => {
    if (!enabled || destroyed) return;
    if (syncRafId || syncTimeoutId) return;
    const raf = typeof G.requestAnimationFrame === 'function' ? G.requestAnimationFrame : null;
    const run = () => {
      syncRafId = 0;
      syncTimeoutId = 0;
      renderNow();
    };
    if (raf) syncRafId = raf(run);
    else syncTimeoutId = setTimeout(run, 16);

    if (withSettle) {
      if (settleTimerId) clearTimeout(settleTimerId);
      settleTimerId = setTimeout(() => {
        settleTimerId = 0;
        if (enabled && !destroyed) {
          const bar = docOf()?.getElementById?.(BAR_ID);
          if (bar && bar.getAttribute('data-empty') !== '1') {
            updateLeftControlsInset(bar);
            updateScrollFades(bar);
          }
        }
      }, 320);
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
    if (!tabs.length || digit > tabs.length) return;
    ev.preventDefault();
    navigateToConversation(tabs[digit - 1].id);
  };

  const onStorage = (ev) => {
    if (!enabled || destroyed) return;
    if (!ev || ev.key === null || ev.key === STORAGE_KEY) {
      scheduleRender();
    }
  };

  const onRouteEvent = () => {
    if (!enabled || destroyed) return;
    scheduleRender(true);
  };

  const onCompareEvent = () => {
    if (!enabled || destroyed) return;
    renderNow();
  };

  const onDocClick = (ev) => {
    if (!enabled || destroyed) return;
    const t = ev?.target;
    if (t?.closest?.('[data-testid="sidebar-toggle"]')) {
      scheduleRender(true);
    }
  };

  const onResize = () => {
    if (!enabled || destroyed) return;
    const bar = docOf()?.getElementById?.(BAR_ID);
    if (bar && bar.getAttribute('data-empty') !== '1') {
      updateLeftControlsInset(bar);
      updateScrollFades(bar);
    }
  };

  const isOwnedMutation = (mut) => {
    const isOwnedEl = (n) => {
      if (!n || n.nodeType !== 1) return false;
      return Boolean(n.closest?.(`[data-ag-owned="1"], #${BAR_ID}, .ag-pt-star-btn`));
    };
    if (isOwnedEl(mut.target)) return true;
    const checkList = (nodes) => {
      if (!nodes || !nodes.length) return true;
      for (let i = 0; i < nodes.length; i += 1) {
        if (!isOwnedEl(nodes[i])) return false;
      }
      return true;
    };
    return (mut.addedNodes?.length || mut.removedNodes?.length)
      ? checkList(mut.addedNodes) && checkList(mut.removedNodes)
      : false;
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
        let sawHostMut = routeChanged;
        if (!sawHostMut) {
          for (let i = 0; i < muts.length; i += 1) {
            if (!isOwnedMutation(muts[i])) {
              sawHostMut = true;
              break;
            }
          }
        }
        if (sawHostMut) scheduleRender(routeChanged);
      });
      try {
        docObserver.observe(D.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-cascade-id', 'data-ag-cs-row-running', 'data-selected', 'data-ag-cs-sidebar-collapsed'] });
      } catch {
        try { docObserver.observe(D.body, { childList: true, subtree: true }); } catch {}
      }
    }

    if (!resizeObserver && typeof G.ResizeObserver === 'function') {
      resizeObserver = new G.ResizeObserver(() => {
        if (!enabled || destroyed) return;
        const bar = D.getElementById?.(BAR_ID);
        if (bar && bar.getAttribute('data-empty') !== '1') {
          updateLeftControlsInset(bar);
          updateScrollFades(bar);
        }
      });
    }

    if (!listenersBound && W && typeof W.addEventListener === 'function') {
      listenersBound = true;
      W.addEventListener('keydown', onKeyDown, true);
      W.addEventListener('storage', onStorage);
      W.addEventListener('popstate', onRouteEvent);
      W.addEventListener(COMPARE_EVENT, onCompareEvent);
      W.addEventListener('resize', onResize, { passive: true });
      D.addEventListener?.('click', onDocClick, true);
    }

    if (!statusTimer) {
      statusTimer = setInterval(() => {
        if (!enabled || destroyed || D.hidden) return;
        const tabs = readTabs();
        const effOpen = Boolean(getEffCompareBridge()?.getTabState?.()?.open);
        if (!tabs.length && !effOpen && String(locOf()?.href || '') === lastUrl) return;
        renderNow();
      }, 2000);
    }
  };

  const cleanupDomAndObservers = () => {
    if (syncRafId && typeof G.cancelAnimationFrame === 'function') {
      try { G.cancelAnimationFrame(syncRafId); } catch {}
    }
    syncRafId = 0;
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

    const D = docOf();
    const W = winOf();
    if (listenersBound && W && typeof W.removeEventListener === 'function') {
      W.removeEventListener('keydown', onKeyDown, true);
      W.removeEventListener('storage', onStorage);
      W.removeEventListener('popstate', onRouteEvent);
      W.removeEventListener(COMPARE_EVENT, onCompareEvent);
      W.removeEventListener('resize', onResize);
      D?.removeEventListener?.('click', onDocClick, true);
      listenersBound = false;
    }

    if (D) {
      try { D.getElementById?.(BAR_ID)?.remove?.(); } catch {}
      try { D.querySelectorAll?.('.ag-pt-star-btn').forEach((n) => n.remove()); } catch {}
      try { D.querySelectorAll?.('[data-ag-pt-active]').forEach((n) => n.removeAttribute('data-ag-pt-active')); } catch {}
    }
    lastActiveId = '';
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
    attachObservers();
    renderNow();
  };

  const refresh = () => {
    if (!enabled || destroyed) return;
    renderNow();
  };

  const destroy = () => {
    destroyed = true;
    enabled = false;
    cleanupDomAndObservers();
    runningSet.clear();
    unreadDoneSet.clear();
    cachedStore = null;
    cachedRouter = null;
  };

  const getDebugState = () => {
    const D = docOf();
    const bar = D?.getElementById?.(BAR_ID) || null;
    return {
      enabled,
      destroyed,
      scopeKey: getScopeKey(),
      tabsCount: readTabs().length,
      activeId: getActiveConversationId(),
      barMounted: Boolean(bar && bar.isConnected !== false),
      barEmpty: bar ? bar.getAttribute('data-empty') === '1' : true,
      leftInset: bar?.style?.getPropertyValue?.('--ag-pt-left-inset') || '',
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
    getStorageKey: getStoreKey,
    getDebugState,
  };

  G.__agPrismPinnedTabs = api;
  const W = winOf();
  if (W && W !== G) W.__agPrismPinnedTabs = api;
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this);
