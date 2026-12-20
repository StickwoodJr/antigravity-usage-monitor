import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createMockDom } from './mock-dom.mjs';
import {
  mapPrismPatchToSettingsPatch,
  mapSettingsToPrismRuntimeConfig,
} from '../shared/settings-normalization.mjs';
import { normalizeFullSettings } from '../backend/settings-schema.mjs';
import { buildPrismChannel1Expression } from '../prism/prism-bundler.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUX_SPLIT_PATH = path.resolve(__dirname, '../prism/aux-split.js');
const STORAGE_KEY_V2 = 'ag-prism:aux-split.v2';
const LEGACY_STORAGE_KEY_V1 = 'ag-prism:aux-split.v1';

function createStorageMock() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(String(k), String(v)); },
    removeItem(k) { map.delete(k); },
    clear() { map.clear(); },
  };
}

function createMockSidePanelRedux(initialConvId = 'conv-aaa', initialTabs = []) {
  const state = {
    sidePanelV2: {
      conversationPanes: {
        [initialConvId]: {
          tabs: initialTabs.map((t) => ({ ...t })),
          activeTabId: initialTabs[0]?.id || 'newTab__empty',
          tabOrder: initialTabs.map((t) => t.id),
        },
      },
      customViewPanes: {},
    },
  };
  const listeners = new Set();
  const actions = [];

  const getPane = (scope, create = false) => {
    const key = scope.kind === 'customView' ? scope.viewId : scope.cascadeId;
    const bag = scope.kind === 'customView' ? state.sidePanelV2.customViewPanes : state.sidePanelV2.conversationPanes;
    if (!bag[key] && create) bag[key] = { tabs: [], activeTabId: 'newTab__empty', tabOrder: [] };
    return bag[key] || null;
  };

  return {
    actions,
    getState: () => state,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    dispatch(action) {
      actions.push(action);
      const p = action?.payload || {};
      let mutated = false;
      if (action?.type === 'sidePanelV2/setContent' && p.panelScope) {
        const pane = getPane(p.panelScope, true);
        const idx = pane.tabs.findIndex((t) => t.id === p.tabId);
        const nextTab = { id: p.tabId, content: p.content };
        if (idx >= 0) pane.tabs[idx] = nextTab;
        else pane.tabs.push(nextTab);
        if (!p.background) pane.activeTabId = p.tabId;
        pane.tabOrder = pane.tabs.map((t) => t.id);
        mutated = true;
      } else if (action?.type === 'sidePanelV2/clearContent' && p.panelScope) {
        const pane = getPane(p.panelScope, false);
        if (pane) {
          pane.tabs = pane.tabs.filter((t) => t.id !== p.tabId);
          pane.tabOrder = pane.tabs.map((t) => t.id);
          if (pane.activeTabId === p.tabId) pane.activeTabId = pane.tabs[0]?.id || 'newTab__empty';
          mutated = true;
        }
      } else if (action?.type === 'sidePanelV2/setActiveTab' && p.panelScope) {
        const pane = getPane(p.panelScope, true);
        pane.activeTabId = p.tabId;
        mutated = true;
      } else if (action?.type === 'sidePanelV2/openNewTabView' && p.panelScope) {
        const pane = getPane(p.panelScope, true);
        pane.activeTabId = 'newTab__empty';
        mutated = true;
      } else if (action?.type === 'sidePanelV2/reorderTabs' && p.panelScope) {
        const pane = getPane(p.panelScope, false);
        if (pane && Array.isArray(p.orderedTabIds)) {
          const order = new Map(p.orderedTabIds.map((id, idx) => [id, idx]));
          pane.tabs.sort((a, b) => (order.get(a.id) ?? 999) - (order.get(b.id) ?? 999));
          pane.tabOrder = pane.tabs.map((t) => t.id);
          mutated = true;
        }
      } else if (action?.type === 'sidePanelV2/clearTree' && p.panelScope) {
        const key = p.panelScope.kind === 'customView' ? p.panelScope.viewId : p.panelScope.cascadeId;
        const bag = p.panelScope.kind === 'customView' ? state.sidePanelV2.customViewPanes : state.sidePanelV2.conversationPanes;
        delete bag[key];
        mutated = true;
      }
      if (mutated) {
        state.sidePanelV2 = {
          ...state.sidePanelV2,
          conversationPanes: { ...state.sidePanelV2.conversationPanes },
          customViewPanes: { ...state.sidePanelV2.customViewPanes },
        };
      }
      for (const fn of [...listeners]) fn();
    },
  };
}

function mountAuxSplitSandbox({
  host = '127.0.0.1:45929',
  cascadeId = 'conv-aaa',
  initialTabs = [
    { id: 'file__src/index.ts', content: { type: 'fileView', fileView: { fileUri: 'file:///src/index.ts' } } },
    { id: 'review', content: { type: 'reviewChanges', reviewChanges: { cascadeId: 'conv-aaa' } } },
  ],
  initialTerminals = [],
  auxWidth = 584,
  auxHeight = 760,
  initialStorageV2 = null,
  initialStorageV1 = null,
} = {}) {
  const { body, document, docListeners } = createMockDom({
    onCreateElement(node) {
      node.dataset = {};
      node.hidden = false;
      const origStyleSet = node.style.setProperty;
      const propMap = new Map();
      node.style.setProperty = (k, v) => {
        propMap.set(k, String(v));
        node.style[k] = String(v);
        if (typeof origStyleSet === 'function') origStyleSet.call(node.style, k, v);
      };
      node.style.getPropertyValue = (k) => propMap.get(k) || '';
      node.style.removeProperty = (k) => {
        propMap.delete(k);
        delete node.style[k];
      };
      node.cloneNode = () => document.createElement(node.tagName || 'div');
    },
  });

  const enhanceStyle = (node) => {
    const propMap = new Map();
    node.style.setProperty = (k, v) => {
      propMap.set(k, String(v));
      node.style[k] = String(v);
    };
    node.style.getPropertyValue = (k) => propMap.get(k) || '';
    node.style.removeProperty = (k) => {
      propMap.delete(k);
      delete node.style[k];
    };
    return node;
  };

  // Track MutationObserver registrations to assert zero document.body subtree observers
  const moObservations = [];
  class TrackingMO {
    constructor(cb) { this.cb = cb; }
    observe(target, opts) { moObservations.push({ target, opts }); }
    disconnect() {}
  }

  // Track rAF queue manually so we can test coalescing under 200 pointermoves
  let rafSeq = 0;
  const rafMap = new Map();
  const requestAnimationFrame = (fn) => {
    const id = ++rafSeq;
    rafMap.set(id, fn);
    return id;
  };
  const cancelAnimationFrame = (id) => {
    rafMap.delete(id);
  };
  const flushRaf = () => {
    let guard = 0;
    while (rafMap.size > 0 && guard++ < 10) {
      const batch = Array.from(rafMap.entries());
      rafMap.clear();
      for (const [, fn] of batch) fn(Date.now());
    }
  };

  // Build Antigravity aux-pane-split DOM hierarchy
  const split = document.createElement('div');
  split.setAttribute('data-testid', 'aux-pane-split');
  split.setRect({ left: 256, right: 1440, top: 0, bottom: auxHeight, width: 1184, height: auxHeight });

  const leftChat = document.createElement('div');
  leftChat.setRect({ left: 256, right: 856, top: 0, bottom: auxHeight, width: 600, height: auxHeight });

  const auxPane = document.createElement('div');
  auxPane.setRect({ left: 856, right: 856 + auxWidth, top: 0, bottom: auxHeight, width: auxWidth, height: auxHeight });

  const openContainer = enhanceStyle(document.createElement('div'));
  openContainer.className = 'h-full w-full';
  openContainer.setAttribute('data-aux-pane-open', 'true');
  openContainer.setAttribute('data-side-panel-open', 'true');
  openContainer.setRect({ left: 856, right: 856 + auxWidth, top: 0, bottom: auxHeight, width: auxWidth, height: auxHeight });

  const buildPaneDom = (paneId, paneTop, paneH) => {
    const scopeEl = document.createElement('div');
    scopeEl.className = 'h-full w-full flex flex-col browser-hole-ancestor';
    scopeEl.setAttribute('data-side-panel-focus-scope', 'true');
    if (paneId === 'bottom') scopeEl.setAttribute('data-ag-ss-pane', 'bottom');
    scopeEl.setRect({ left: 856, right: 856 + auxWidth, top: paneTop, bottom: paneTop + paneH, width: auxWidth, height: paneH });

    const strip = document.createElement('div');
    strip.setAttribute('data-side-panel-strip', 'true');
    strip.setRect({ left: 856, right: 856 + auxWidth, top: paneTop, bottom: paneTop + 40, width: auxWidth, height: 40 });

    const scroller = document.createElement('div');
    scroller.setAttribute('data-testid', 'side-panel-tab-strip-scroller');
    scroller.setRect({ left: 862, right: 1220, top: paneTop + 4, bottom: paneTop + 36, width: 358, height: 32 });

    const bodyEl = document.createElement('div');
    bodyEl.setAttribute('data-side-panel-body', 'true');
    bodyEl.setRect({ left: 856, right: 856 + auxWidth, top: paneTop + 40, bottom: paneTop + paneH, width: auxWidth, height: paneH - 40 });

    strip.appendChild(scroller);
    scopeEl.appendChild(strip);
    scopeEl.appendChild(bodyEl);
    return { scopeEl, strip, scroller, bodyEl };
  };

  const topPaneDom = buildPaneDom('top', 0, auxHeight);
  openContainer.appendChild(topPaneDom.scopeEl);
  auxPane.appendChild(openContainer);
  split.appendChild(leftChat);
  split.appendChild(auxPane);
  body.appendChild(split);

  // Build mock Redux store, Router, TerminalStore, WorkspaceScope, and React 18 Fiber chain
  const reduxStore = createMockSidePanelRedux(cascadeId, initialTabs);
  const routerNavCalls = [];
  const routerState = { location: { pathname: `/c/${cascadeId}`, search: { tab: initialTabs[0]?.id } } };
  const realRouter = {
    state: routerState,
    __store: {
      get state() { return routerState; },
      get: () => routerState,
      subscribe: () => () => {},
    },
    parseLocation: () => routerState.location,
    navigate(opts) {
      routerNavCalls.push(opts);
      if (opts && typeof opts.search === 'function') {
        routerState.location.search = opts.search(routerState.location.search);
      }
      return Promise.resolve();
    },
  };

  const processesById = new Map();
  let nextTermSeq = 1;
  const listsChangedEvents = [];
  for (const t of initialTerminals) {
    processesById.set(t.terminalId, {
      listKey: `conv:${cascadeId}`,
      proc: {
        terminalId: t.terminalId,
        title: t.title || 'bash',
        conversationId: cascadeId,
        disposed: false,
        dispose() { this.disposed = true; },
      },
    });
  }
  const realTerminalStore = {
    processesById,
    splitGroupProvider: { getState: () => new Map() },
    listsChanged: { fire: (keys) => listsChangedEvents.push(Array.from(keys)) },
    detach(id) {
      const e = processesById.get(id);
      processesById.delete(id);
      return e;
    },
    async createTerminal(opts) {
      const terminalId = `term-new-${nextTermSeq++}`;
      const proc = {
        terminalId,
        title: 'zsh',
        conversationId: opts?.conversationId || cascadeId,
        disposed: false,
        dispose() { this.disposed = true; },
      };
      processesById.set(terminalId, { listKey: `conv:${proc.conversationId}`, proc });
      return proc;
    },
  };

  const workspaceScopeCalls = [];
  const realWorkspaceScopeVal = {
    surface: 'auxPane',
    useWorkspaceScope(convId) {
      workspaceScopeCalls.push(convId);
      return { workspaceUri: `file:///workspace/${convId || 'default'}`, terminalAvailable: true };
    },
  };

  const REACT_EL = Symbol.for('react.element');
  const DMb = function DMbProvider() {};
  const Hze = function HostSidePanel() {};
  const RouterCtx = { Provider: function RouterProvider() {} };
  const TerminalCtx = { Provider: function TerminalProvider() {} };
  const WorkspaceCtx = { Provider: function WorkspaceProvider() {} };

  let activePrimaryScope = { kind: 'cascadeId', cascadeId };
  let activeCascadeId = cascadeId;

  const OriginalGze = function OriginalGze() {
    return {
      $$typeof: REACT_EL,
      type: 'div',
      key: null,
      ref: null,
      props: {
        'data-aux-pane-open': true,
        children: {
          $$typeof: REACT_EL,
          type: DMb,
          key: null,
          ref: null,
          props: {
            value: activeCascadeId,
            children: {
              $$typeof: REACT_EL,
              type: Hze,
              key: null,
              ref: null,
              props: { panelScope: activePrimaryScope },
            },
          },
        },
      },
    };
  };

  // Fiber chain: divFiber -> gzeFiber -> workspaceFiber -> terminalFiber -> routerFiber -> reduxFiber
  const reduxFiber = { tag: 10, type: {}, memoizedProps: { store: reduxStore, value: { store: reduxStore } }, return: null };
  const routerFiber = { tag: 10, type: { _context: RouterCtx }, memoizedProps: { value: realRouter }, return: reduxFiber };
  const terminalFiber = { tag: 10, type: { _context: TerminalCtx }, memoizedProps: { value: realTerminalStore }, return: routerFiber };
  const wsFiber = { tag: 10, type: { _context: WorkspaceCtx }, memoizedProps: { value: realWorkspaceScopeVal }, return: terminalFiber };

  const gzeHook = { queue: { value: true, getSnapshot: () => true }, next: null };
  const gzeFiber = {
    tag: 0,
    type: OriginalGze,
    elementType: OriginalGze,
    memoizedState: gzeHook,
    memoizedProps: {},
    alternate: null,
    return: wsFiber,
  };
  const divFiber = {
    tag: 5,
    type: 'div',
    memoizedProps: OriginalGze().props,
    return: gzeFiber,
  };
  openContainer.__reactFiber$test = divFiber;

  // Mini React reconciler driver for Gze + AuxSplitController so we can test real render output!
  let mountedController = null;
  let lastGzeOutput = null;
  let lastControllerOutput = null;
  let bottomPaneDom = null;
  let renderedSashEl = null;

  const renderTabsIntoScroller = (scroller, tabs, paneTop) => {
    while (scroller.children.length > 0) scroller.removeChild(scroller.children[0]);
    let x = 862;
    for (const t of tabs) {
      const wrap = document.createElement('div');
      wrap.className = 'agy-aux-tab';
      wrap.setRect({ left: x, right: x + 110, top: paneTop + 4, bottom: paneTop + 34, width: 110, height: 30 });
      const btn = document.createElement('button');
      btn.setAttribute('type', 'button');
      btn.setAttribute('data-tab-id', t.id);
      btn.setAttribute('title', t.title || t.id);
      btn.textContent = t.title || t.id;
      const closeBtn = document.createElement('button');
      closeBtn.setAttribute('type', 'button');
      closeBtn.setAttribute('aria-label', `Close ${t.title || t.id}`);
      wrap.appendChild(btn);
      wrap.appendChild(closeBtn);
      scroller.appendChild(wrap);
      x += 114;
    }
  };

  const syncDomFromController = () => {
    // Sync top tabs from Redux + non-bottom terminals
    const sp = reduxStore.getState().sidePanelV2;
    const topSlice = sp.conversationPanes[activePrimaryScope.cascadeId] || { tabs: [] };
    const topTerms = Array.from(realTerminalStore.processesById.values()).map((e) => ({
      id: `terminal__${e.proc.terminalId}`,
      title: e.proc.title,
    }));
    const isSplit = Boolean(lastControllerOutput);
    const ratio = sandbox.__agPrismAuxSplit?.getState?.().ratio ?? 0.5;
    const topH = isSplit ? Math.round(auxHeight * ratio) : auxHeight;
    topPaneDom.scopeEl.setRect({ left: 856, right: 856 + auxWidth, top: 0, bottom: topH, width: auxWidth, height: topH });
    topPaneDom.strip.setRect({ left: 856, right: 856 + auxWidth, top: 0, bottom: 40, width: auxWidth, height: 40 });
    renderTabsIntoScroller(topPaneDom.scroller, [...topSlice.tabs, ...topTerms], 0);

    if (renderedSashEl) { try { renderedSashEl.remove(); } catch {} renderedSashEl = null; }
    if (bottomPaneDom) { try { bottomPaneDom.scopeEl.remove(); } catch {} bottomPaneDom = null; }

    if (Array.isArray(lastControllerOutput)) {
      const [sashVNode] = lastControllerOutput;
      renderedSashEl = document.createElement('div');
      renderedSashEl.id = sashVNode.props.id;
      renderedSashEl.className = sashVNode.props.className;
      renderedSashEl.setAttribute('data-ag-owned', '1');
      if (sashVNode.props.onPointerDown) renderedSashEl.addEventListener('pointerdown', sashVNode.props.onPointerDown);
      if (sashVNode.props.onDoubleClick) renderedSashEl.addEventListener('dblclick', sashVNode.props.onDoubleClick);
      if (sashVNode.props.onKeyDown) renderedSashEl.addEventListener('keydown', sashVNode.props.onKeyDown);
      openContainer.appendChild(renderedSashEl);

      bottomPaneDom = buildPaneDom('bottom', topH + 1, auxHeight - topH - 1);
      const bKey = `ag-aux-b::cascadeId:${activePrimaryScope.cascadeId}`;
      const botSlice = sp.conversationPanes[bKey] || { tabs: [] };
      // Extract bottom terminal proxy from rendered tree to read bottom terminals
      let cur = lastControllerOutput[1]?.props?.children;
      let botTermProxy = null;
      while (cur && typeof cur === 'object') {
        if (cur.type === TerminalCtx.Provider) botTermProxy = cur.props.value;
        cur = cur.props?.children;
      }
      const botTerms = botTermProxy
        ? Array.from(botTermProxy.processesById.values()).map((e) => ({
            id: `terminal__${e.proc.terminalId}`,
            title: e.proc.title,
          }))
        : [];
      renderTabsIntoScroller(bottomPaneDom.scroller, [...botSlice.tabs, ...botTerms], topH + 1);
      openContainer.appendChild(bottomPaneDom.scopeEl);
    }
  };

  const runGzeRender = () => {
    lastGzeOutput = gzeFiber.type(gzeFiber.memoizedProps);
    gzeHook.queue.value = true;
    const children = lastGzeOutput?.props?.children;
    const ctrlEl = Array.isArray(children) ? children[1] : null;
    if (ctrlEl && typeof ctrlEl.type === 'function' && ctrlEl.type.prototype?.isReactComponent) {
      if (!mountedController || mountedController.constructor !== ctrlEl.type) {
        mountedController = new ctrlEl.type(ctrlEl.props);
        mountedController.updater = {
          enqueueForceUpdate(inst) {
            lastControllerOutput = inst.render();
            syncDomFromController();
            inst.componentDidUpdate?.();
          },
        };
        lastControllerOutput = mountedController.render();
        syncDomFromController();
        mountedController.componentDidMount?.();
      } else {
        mountedController.props = ctrlEl.props;
        lastControllerOutput = mountedController.render();
        syncDomFromController();
        mountedController.componentDidUpdate?.();
      }
    } else {
      if (mountedController) {
        mountedController.componentWillUnmount?.();
        mountedController = null;
      }
      lastControllerOutput = null;
      syncDomFromController();
    }
  };

  // Wire Redux subscriber to simulate React 18 useSyncExternalStore nudge on Gze
  reduxStore.subscribe(() => {
    let anyChanged = false;
    for (let h = gzeFiber.memoizedState; h; h = h.next) {
      if (h.queue && typeof h.queue.getSnapshot === 'function') {
        const snap = h.queue.getSnapshot();
        if (!Object.is(h.queue.value, snap) && !Object.is(h.memoizedState, snap)) {
          h.queue.value = snap;
          h.memoizedState = snap;
          anyChanged = true;
        }
      }
    }
    if (anyChanged) {
      runGzeRender();
    } else if (mountedController) {
      lastControllerOutput = mountedController.render();
      syncDomFromController();
    }
  });

  const localStorage = createStorageMock();
  if (initialStorageV2) localStorage.setItem(STORAGE_KEY_V2, JSON.stringify(initialStorageV2));
  if (initialStorageV1) localStorage.setItem(LEGACY_STORAGE_KEY_V1, JSON.stringify(initialStorageV1));

  let resizeEvents = 0;
  const winListeners = new Map();
  const win = {
    location: { host, origin: `http://${host}`, pathname: `/c/${cascadeId}` },
    localStorage,
    document,
    Event: class FakeEvent { constructor(type) { this.type = type; } },
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    removeEventListener(t, fn) {
      if (!winListeners.has(t)) return;
      winListeners.set(t, winListeners.get(t).filter((x) => x !== fn));
    },
    dispatchEvent(ev) {
      if (ev?.type === 'resize') resizeEvents += 1;
      for (const fn of winListeners.get(ev?.type) || []) fn(ev);
    },
  };

  const perfSpans = [];
  const sandbox = {
    globalThis: null,
    window: win,
    document,
    location: win.location,
    localStorage,
    URL,
    CSS: { escape: (x) => String(x) },
    console,
    performance: { now: () => Date.now() },
    setTimeout,
    clearTimeout,
    requestAnimationFrame,
    cancelAnimationFrame,
    MutationObserver: TrackingMO,
    ResizeObserver: class MockRO { observe() {} disconnect() {} },
    __agPerfProbe: { recordSpan: (name, ms) => perfSpans.push({ name, ms }) },
  };
  sandbox.globalThis = sandbox;
  win.globalThis = sandbox;

  const src = fs.readFileSync(AUX_SPLIT_PATH, 'utf8');
  vm.runInNewContext(src, sandbox, { filename: 'aux-split.js' });

  const fireDocEvent = (type, evInit = {}) => {
    const ev = {
      type,
      button: 0,
      clientX: 900,
      clientY: 20,
      target: evInit.target || body,
      key: evInit.key || '',
      altKey: false,
      shiftKey: false,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
      stopImmediatePropagation() { this.propagationStopped = true; },
      ...evInit,
    };
    for (const fn of [...(docListeners.get(type) || [])]) fn(ev);
    return ev;
  };

  const switchConversation = (nextConvId, nextTabs = []) => {
    activeCascadeId = nextConvId;
    activePrimaryScope = { kind: 'cascadeId', cascadeId: nextConvId };
    win.location.pathname = `/c/${nextConvId}`;
    if (!reduxStore.getState().sidePanelV2.conversationPanes[nextConvId]) {
      reduxStore.getState().sidePanelV2.conversationPanes[nextConvId] = {
        tabs: nextTabs.map((t) => ({ ...t })),
        activeTabId: nextTabs[0]?.id || 'newTab__empty',
        tabOrder: nextTabs.map((t) => t.id),
      };
    }
    runGzeRender();
    flushRaf();
  };

  const getRenderedProviders = () => {
    const found = {};
    let cur = lastControllerOutput?.[1]?.props?.children;
    while (cur && typeof cur === 'object') {
      if (cur.type === RouterCtx.Provider) found.router = cur.props.value;
      if (cur.type === TerminalCtx.Provider) found.terminalStore = cur.props.value;
      if (cur.type === WorkspaceCtx.Provider) found.workspaceScope = cur.props.value;
      if (cur.type === DMb) found.cascadeId = cur.props.value;
      if (cur.type === Hze) found.panelScope = cur.props.panelScope;
      cur = cur.props?.children;
    }
    return found;
  };

  return {
    api: sandbox.__agPrismAuxSplit,
    document,
    docListeners,
    openContainer,
    topPaneDom,
    getBottomPaneDom: () => bottomPaneDom,
    getSashEl: () => renderedSashEl,
    reduxStore,
    realRouter,
    routerNavCalls,
    realTerminalStore,
    listsChangedEvents,
    workspaceScopeCalls,
    gzeFiber,
    OriginalGze,
    localStorage,
    moObservations,
    perfSpans,
    flushRaf,
    fireDocEvent,
    switchConversation,
    getRenderedProviders,
    getResizeEvents: () => resizeEvents,
    getLastGzeOutput: () => lastGzeOutput,
  };
}

test('schema defaults, normalization, pure helpers, and Channel 1 bundler compilation', () => {
  const defaults = normalizeFullSettings({});
  assert.equal(defaults.prismAuxSplit, 'on');
  assert.equal(normalizeFullSettings({ prismAuxSplit: 'off' }).prismAuxSplit, 'off');
  assert.equal(mapSettingsToPrismRuntimeConfig({ prismAuxSplit: 'on' }).auxSplit, 'on');
  assert.equal(mapSettingsToPrismRuntimeConfig({ prismAuxSplit: 'off' }).auxSplit, 'off');
  assert.deepEqual(mapPrismPatchToSettingsPatch({ auxSplit: 'off' }), { prismAuxSplit: 'off' });
  assert.deepEqual(mapPrismPatchToSettingsPatch({ auxSplit: 'on' }), { prismAuxSplit: 'on' });

  const env = mountAuxSplitSandbox();
  try {
    // plugin:// URL normalization fixes the /panel/ pathname mismatch
    assert.deepEqual({ ...env.api._normalizeSidecarUrl('plugin://usage-monitor/panel/') }, {
      sidecarId: 'usage-monitor/panel',
      path: '/',
    });
    assert.deepEqual({ ...env.api._normalizeSidecarUrl('plugin://usage-monitor/panel/efficiency?conversationId=abc') }, {
      sidecarId: 'usage-monitor/panel',
      path: '/efficiency',
    });
    assert.deepEqual({ ...env.api._normalizeSidecarUrl('http://127.0.0.1:42057/efficiency?conversationId=abc', 'usage-monitor/panel') }, {
      sidecarId: 'usage-monitor/panel',
      path: '/efficiency',
    });

    // Magnetic detents snap at 33.3%, 50%, 66.7% and bypass with Alt
    assert.equal(env.api._applyMagneticDetent(0.505, 800, false), 0.5);
    assert.notEqual(env.api._applyMagneticDetent(0.505, 800, true), 0.5);
    assert.equal(env.api._applyMagneticDetent(0.335, 800, false), 0.333);
  } finally {
    env.api.destroy();
  }

  const workDir = mkdtempSync(path.join(tmpdir(), 'ag-aux-split-bundle-'));
  const cachePath = path.join(workDir, '.prism-bundle-cache.json');
  try {
    const ch1 = buildPrismChannel1Expression({ palette: 'obsidian', auxSplit: 'on' }, { cachePath, forceRecompile: true });
    assert.ok(ch1.expression.includes('__agPrismAuxSplit'), 'Channel 1 bundle includes aux-split.js');
    assert.ok(ch1.expression.includes('ag-prism-aux-split-ghost'), 'Channel 1 bundle includes ghost CSS');
    assert.doesNotThrow(() => new vm.Script(ch1.expression));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('supports ANY tab type (Files + Review, two simultaneous Plugins, Browser) with zero Pane 1 remount and isolated Router proxy', () => {
  const env = mountAuxSplitSandbox({
    cascadeId: 'conv-files-review',
    initialTabs: [
      { id: 'file__src/app.js', content: { type: 'fileView', fileView: { fileUri: 'file:///src/app.js' } } },
      { id: 'review', content: { type: 'reviewChanges', reviewChanges: { cascadeId: 'conv-files-review' } } },
      { id: 'sidecar__usage-monitor/panel__/', content: { type: 'sidecarView', sidecarView: { sidecarId: 'usage-monitor/panel', path: '/', url: 'http://127.0.0.1:42057/' } } },
      { id: 'sidecar__usage-monitor/panel__/efficiency', content: { type: 'sidecarView', sidecarView: { sidecarId: 'usage-monitor/panel', path: '/efficiency', url: 'http://127.0.0.1:42057/efficiency' } } },
    ],
    initialStorageV1: { legacy: true },
  });
  try {
    env.api.sync({ auxSplit: 'on' });
    env.flushRaf();

    // Legacy v1 key cleaned up automatically
    assert.equal(env.localStorage.getItem(LEGACY_STORAGE_KEY_V1), null);
    // Zero-remount fiber wrap: elementType stays OriginalGze, child[0] keeps exact DMb element
    assert.equal(env.gzeFiber.elementType, env.OriginalGze);
    assert.equal(env.gzeFiber.type.__agPrismWrapped, true);
    assert.equal(env.getLastGzeOutput().props.children[0].key, null);

    // Drag Review tab down to bottom half -> splits Files (top) + Review (bottom) with NO terminal or sidecar!
    const reviewBtn = env.topPaneDom.scroller.querySelector('button[data-tab-id="review"]');
    assert.ok(reviewBtn);
    env.fireDocEvent('pointerdown', { target: reviewBtn, clientX: 1000, clientY: 20 });
    // Small move (<6px) does not engage drag
    env.fireDocEvent('pointermove', { target: reviewBtn, clientX: 1002, clientY: 22 });
    assert.equal(env.api.getDebugState().draggingTab, false);

    // Cross threshold -> Drag Shield (with data-browser-occluder) & GPU Ghost mount immediately!
    env.fireDocEvent('pointermove', { target: reviewBtn, clientX: 1000, clientY: 32 });
    env.flushRaf();
    assert.equal(env.api.getDebugState().draggingTab, true);
    const shield = env.document.getElementById('ag-prism-aux-split-shield');
    assert.ok(shield && !shield.hidden);
    assert.equal(shield.getAttribute('data-browser-occluder'), 'true');
    const ghost = env.document.getElementById('ag-prism-aux-split-ghost');
    assert.ok(ghost && ghost.style.transform.includes('translate3d('));

    // Native HTML5 dragstart is blocked cleanly
    const dsEv = env.fireDocEvent('dragstart', { target: reviewBtn });
    assert.equal(dsEv.defaultPrevented, true);

    // Move into bottom half -> Glassmorphic drop preview shows with translate3d
    env.fireDocEvent('pointermove', { target: env.openContainer, clientX: 1000, clientY: 600 });
    env.flushRaf();
    const drop = env.document.getElementById('ag-prism-aux-split-drop');
    assert.ok(drop && !drop.hidden);
    assert.equal(drop.getAttribute('data-zone'), 'bottom');

    // Drop to commit split
    env.fireDocEvent('pointerup', { target: env.openContainer, clientX: 1000, clientY: 600 });
    env.flushRaf();

    assert.equal(env.api.getState().active, true);
    const sp = env.reduxStore.getState().sidePanelV2;
    const topIds = sp.conversationPanes['conv-files-review'].tabs.map((t) => t.id);
    const botKey = 'ag-aux-b::cascadeId:conv-files-review';
    const botIds = sp.conversationPanes[botKey].tabs.map((t) => t.id);
    assert.deepEqual(botIds, ['review']);
    assert.ok(!topIds.includes('review') && topIds.includes('file__src/app.js'));

    // Also move Usage Efficiency to Bottom while Usage Monitor stays in Top -> TWO DIFFERENT PLUGINS SIMULTANEOUSLY!
    env.api.moveTab('sidecar__usage-monitor/panel__/efficiency', 'top', 'bottom');
    const sp2 = env.reduxStore.getState().sidePanelV2;
    assert.ok(sp2.conversationPanes['conv-files-review'].tabs.some((t) => t.id === 'sidecar__usage-monitor/panel__/'));
    assert.ok(sp2.conversationPanes[botKey].tabs.some((t) => t.id === 'sidecar__usage-monitor/panel__/efficiency'));
    assert.equal(sp2.conversationPanes[botKey].tabs.length, 2, 'Bottom pane holds multiple tabs (Review + Usage Efficiency)');

    // Isolated Router proxy for Bottom Pane: hides ?tab= and routes tab switches exclusively to bottomScope
    const providers = env.getRenderedProviders();
    assert.equal(providers.router.state.location.search.tab, undefined);
    assert.equal(providers.router.__store.get().location.search.tab, undefined);
    const navBefore = env.routerNavCalls.length;
    providers.router.navigate({ search: (prev) => ({ ...prev, tab: 'review' }), replace: true });
    assert.equal(env.routerNavCalls.length, navBefore, 'Bottom pane tab switch never touches real URL router');
    assert.equal(env.reduxStore.getState().sidePanelV2.conversationPanes[botKey].activeTabId, 'review');

    // WorkspaceScope proxy resolves real conversation workspaceUri for bottom pane
    const wsRes = providers.workspaceScope.useWorkspaceScope('');
    assert.equal(wsRes.workspaceUri, 'file:///workspace/conv-files-review');

    // Swap panes flips contents and ratio cleanly
    env.api.setRatio(0.35);
    env.api.swap();
    assert.equal(env.api.getState().ratio, 0.65);
    const spSwapped = env.reduxStore.getState().sidePanelV2;
    assert.ok(spSwapped.conversationPanes['conv-files-review'].tabs.some((t) => t.id === 'review'));
    assert.ok(spSwapped.conversationPanes[botKey].tabs.some((t) => t.id === 'file__src/app.js'));
  } finally {
    env.api.destroy();
  }
});

test('live terminals move between panes without killing PTYs, new terminals open in bottom pane, and closing bottom pane closes its tabs and terminals', async () => {
  const env = mountAuxSplitSandbox({
    cascadeId: 'conv-term',
    initialTabs: [
      { id: 'file__README.md', content: { type: 'fileView', fileView: { fileUri: 'file:///README.md' } } },
      { id: 'review', content: { type: 'reviewChanges', reviewChanges: { cascadeId: 'conv-term' } } },
    ],
    initialTerminals: [
      { terminalId: 'term-1', title: 'bash-1' },
      { terminalId: 'term-2', title: 'bash-2' },
    ],
  });
  try {
    env.api.sync({ auxSplit: 'on' });
    env.flushRaf();

    // Split by moving term-2 to bottom pane (zero PTY teardown on move!)
    env.api.split({ tabId: 'terminal__term-2', fromPane: 'top', position: 'bottom' });
    env.flushRaf();
    // Also move a non-terminal tab (review) into bottom pane
    env.api.moveTab('review', 'top', 'bottom');
    env.flushRaf();

    // Top sees ONLY term-1; Bottom proxy sees ONLY term-2; neither PTY was disposed!
    const topTerms = Array.from(env.realTerminalStore.processesById.values()).map((e) => e.proc.terminalId);
    const { terminalStore: botTermProxy } = env.getRenderedProviders();
    const botTerms = Array.from(botTermProxy.processesById.values()).map((e) => e.proc.terminalId);
    assert.deepEqual(topTerms, ['term-1']);
    assert.deepEqual(botTerms, ['term-2']);
    const term2Proc = env.realTerminalStore.processesById.get('term-2').proc;
    assert.equal(term2Proc.disposed, false);

    // Creating a new terminal inside Bottom pane tags it directly into Bottom pane
    const created = await botTermProxy.createTerminal({ workspaceUri: 'file:///ws' });
    assert.ok(created && created.terminalId);
    const botTermsAfter = Array.from(botTermProxy.processesById.values()).map((e) => e.proc.terminalId);
    assert.deepEqual(botTermsAfter, ['term-2', created.terminalId]);
    assert.deepEqual(
      Array.from(env.realTerminalStore.processesById.values()).map((e) => e.proc.terminalId),
      ['term-1']
    );

    // Closing the bottom pane (unsplit) closes ALL bottom tabs & bottom terminals rather than moving them to Top!
    env.api.unsplit();
    env.flushRaf();
    assert.equal(env.api.getState().active, false);
    const remainingTopTerms = Array.from(env.realTerminalStore.processesById.values()).map((e) => e.proc.terminalId);
    assert.deepEqual(remainingTopTerms, ['term-1'], 'only top pane terminal remains; bottom terminals must be closed');
    assert.equal(term2Proc.disposed, true, 'moved bottom terminal must be disposed when bottom pane is closed');
    assert.equal(created.disposed, true, 'bottom-created terminal must be disposed when bottom pane is closed');
    const st = env.reduxStore.getState().sidePanelV2;
    const topTabIds = (st.conversationPanes['conv-term']?.tabs || []).map((t) => t.id);
    assert.deepEqual(topTabIds, ['file__README.md'], 'bottom non-terminal tabs must be closed instead of moved to top');
    assert.equal(st.conversationPanes['ag-aux-b::cascadeId:conv-term'], undefined, 'bottom pane Redux slice must be cleared');
  } finally {
    env.api.destroy();
  }
});

test('per-conversation split persistence, auto-collapse on closing last bottom tab, and clean destroy restoration', () => {
  const env = mountAuxSplitSandbox({
    cascadeId: 'conv-A',
    initialTabs: [
      { id: 'file__a.js', content: { type: 'fileView', fileView: { fileUri: 'file:///a.js' } } },
      { id: 'review', content: { type: 'reviewChanges', reviewChanges: { cascadeId: 'conv-A' } } },
    ],
  });
  try {
    env.api.sync({ auxSplit: 'on' });
    env.flushRaf();

    env.api.split({ tabId: 'review', fromPane: 'top', position: 'bottom', ratio: 0.42 });
    env.flushRaf();
    assert.equal(env.api.getState().active, true);
    assert.equal(env.api.getState().convKey, 'cascadeId:conv-A');

    // Switch to conv-B -> starts unsplit!
    env.switchConversation('conv-B', [
      { id: 'file__b.js', content: { type: 'fileView', fileView: { fileUri: 'file:///b.js' } } },
    ]);
    assert.equal(env.api.getState().active, false);
    assert.equal(env.api.getState().convKey, 'cascadeId:conv-B');

    // Switch back to conv-A -> restores conv-A's exact split state & ratio!
    env.switchConversation('conv-A');
    assert.equal(env.api.getState().active, true);
    assert.equal(env.api.getState().ratio, 0.42);
    assert.equal(env.reduxStore.getState().sidePanelV2.conversationPanes['ag-aux-b::cascadeId:conv-A'].tabs[0].id, 'review');

    // Close the last tab in bottom pane -> auto-collapses split cleanly
    env.api.closeBottomTab('review');
    env.flushRaf();
    assert.equal(env.api.getState().active, false);
  } finally {
    env.api.destroy();
  }

  // Destroy restores Gze fiber type cleanly
  assert.equal(env.gzeFiber.type, env.OriginalGze);
});

test('performance invariants: zero document.body MutationObserver, zero transitionend listener, rAF-coalesced sash drag with zero mid-drag window resize', async () => {
  const env = mountAuxSplitSandbox({
    cascadeId: 'conv-perf',
    initialTabs: [
      { id: 'file__1.js', content: { type: 'fileView', fileView: { fileUri: 'file:///1.js' } } },
      { id: 'file__2.js', content: { type: 'fileView', fileView: { fileUri: 'file:///2.js' } } },
    ],
  });
  try {
    env.api.sync({ auxSplit: 'on' });
    env.flushRaf();

    // Assert ZERO document.body subtree MutationObserver!
    for (const obs of env.moObservations) {
      assert.notEqual(obs.target, env.document.body, 'Must never observe document.body');
      assert.equal(obs.opts?.subtree, false, 'Scoped observer must use subtree: false');
    }
    // Assert ZERO global transitionend capture listeners!
    assert.equal((env.docListeners.get('transitionend') || []).length, 0);

    // Split and start sash drag
    env.api.split({ tabId: 'file__2.js', fromPane: 'top', position: 'bottom' });
    env.flushRaf();

    const sash = env.getSashEl();
    assert.ok(sash);
    sash.dispatchEvent({ type: 'pointerdown', button: 0, target: sash, clientY: 380, preventDefault() {}, stopPropagation() {} });
    assert.equal(env.document.documentElement.getAttribute('data-ag-cs-resizing'), '1');

    const resizesBefore = env.getResizeEvents();
    const spansBefore = env.perfSpans.filter((s) => s.name === 'auxSplit.sashFrame').length;
    // Fire 200 rapid pointermove events before a single rAF ticks
    for (let i = 0; i < 200; i += 1) {
      env.fireDocEvent('pointermove', { clientY: 220 + i });
    }
    // Still zero sash frames computed before rAF!
    assert.equal(env.perfSpans.filter((s) => s.name === 'auxSplit.sashFrame').length, spansBefore);
    env.flushRaf();
    // All 200 pointermoves coalesced into EXACTLY 1 rAF frame!
    assert.equal(env.perfSpans.filter((s) => s.name === 'auxSplit.sashFrame').length, spansBefore + 1);
    // ZERO window.resize events fired during drag!
    assert.equal(env.getResizeEvents(), resizesBefore);

    // Commit sash drag -> releases resizing shield and fires single debounced post-commit resize
    env.fireDocEvent('pointerup', { clientY: 420 });
    assert.equal(env.document.documentElement.getAttribute('data-ag-cs-resizing'), null);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(env.getResizeEvents(), resizesBefore + 1);
  } finally {
    env.api.destroy();
  }
});

test('deep React 18 fiber tree (>180 depth), multi-hook Gze nudge, terminal groupKey + conv: listKey remap, and global createTerminal routing', async () => {
  const env = mountAuxSplitSandbox({
    cascadeId: 'conv-deep',
    initialTabs: [
      { id: 'sidecar__usage-monitor/panel__/', content: { type: 'sidecarView', sidecarView: { sidecarId: 'usage-monitor/panel', url: 'plugin://usage-monitor/panel/' } } },
    ],
    initialTerminals: [
      { terminalId: 'mock-term-1', title: 'bash' },
    ],
  });
  try {
    // 1. Splice 185 intermediate fibers between gzeFiber and wsFiber (real Antigravity depth is ~190!)
    let chain = env.gzeFiber.return;
    for (let i = 0; i < 185; i += 1) {
      chain = { tag: 5, type: 'div', memoizedProps: {}, return: chain };
    }
    env.gzeFiber.return = chain;

    // 2. Wire React-Redux subscription.notifyNestedSubs() and multiple useSyncExternalStore hooks on Gze
    let notifyCount = 0;
    let reduxFiber = chain;
    while (reduxFiber && !reduxFiber.memoizedProps?.value?.store) reduxFiber = reduxFiber.return;
    assert.ok(reduxFiber, 'mock redux provider should exist at depth > 185');
    reduxFiber.memoizedProps.value.subscription = {
      notifyNestedSubs() {
        notifyCount += 1;
        // Simulate React 18 checking BOTH queue.value AND memoizedState !== getSnapshot()
        let sawBothNudged = false;
        for (let h = env.gzeFiber.memoizedState; h; h = h.next) {
          if (h.queue && typeof h.queue.getSnapshot === 'function') {
            const snap = h.queue.getSnapshot();
            if (!Object.is(h.queue.value, snap) && !Object.is(h.memoizedState, snap)) {
              sawBothNudged = true;
            }
          }
        }
        if (sawBothNudged) env.reduxStore.dispatch({ type: '@@test/sync-render' });
      },
    };
    const routerHook = { memoizedState: '/c/conv-deep', queue: { value: '/c/conv-deep', getSnapshot: () => '/c/conv-deep' }, next: null };
    const reduxHook = { memoizedState: true, queue: { value: true, getSnapshot: () => true }, next: null };
    routerHook.next = reduxHook;
    env.gzeFiber.memoizedState = routerHook;

    // 3. Add getTerminalGroupKey returning "split-<id>" (matching Antigravity's real terminal store)
    env.realTerminalStore.getTerminalGroupKey = (tid) => `split-${tid}`;

    env.api.sync({ auxSplit: 'on' });
    env.flushRaf();

    // Must discover Redux/Router past depth 140 AND trigger Gze via notifyNestedSubs + memoizedState nudge
    assert.equal(env.api.getDebugState().hostBridged, true);
    assert.equal(env.api.getDebugState().controllerMounted, true);
    assert.ok(notifyCount >= 1, 'must notify React-Redux nested subscribers');

    // 4. Move terminal using split-prefixed groupKey -> bottom proxy remaps conv:* -> conv:
    env.api.split({ tabId: 'terminal__split-mock-term-1', fromPane: 'top', position: 'bottom' });
    env.flushRaf();
    assert.deepEqual(Array.from(env.realTerminalStore.processesById.values()).map((e) => e.proc.terminalId), []);
    const { terminalStore: botTermProxy } = env.getRenderedProviders();
    const botEntries = Array.from(botTermProxy.processesById.values());
    assert.equal(botEntries.length, 1);
    assert.equal(botEntries[0].proc.terminalId, 'mock-term-1');
    assert.equal(botEntries[0].listKey, 'conv:', 'bottom proxy must remap conv:<id> listKey to conv: for draft scope');

    // 5. Global command handler calling realTerminalStore.createTerminal directly while bottom pane is focused
    env.api.focusPane('bottom');
    const createdViaGlobal = await env.realTerminalStore.createTerminal({ conversationId: 'conv-deep' });
    assert.ok(createdViaGlobal && createdViaGlobal.terminalId);
    const botIds = Array.from(botTermProxy.processesById.values()).map((e) => e.proc.terminalId);
    assert.ok(botIds.includes(createdViaGlobal.terminalId), 'global createTerminal while bottom focused must route to bottom pane');
    assert.deepEqual(Array.from(env.realTerminalStore.processesById.values()).map((e) => e.proc.terminalId), []);

    // 6. Error boundary contract on AuxSplitController isolates secondary pane errors
    const Ctrl = env.api._AuxSplitController;
    assert.equal(Ctrl.getDerivedStateFromError(new Error('boom'))?.hasError, true);
    assert.equal(typeof Ctrl.prototype.componentDidCatch, 'function');
  } finally {
    env.api.destroy();
  }
});

test('UX polish: Usage Monitor full-live initial ratio, bottom-pane second tab routing, and MRU fallback on active tab drag', async () => {
  const env = mountAuxSplitSandbox({
    cascadeId: 'conv-ux',
    auxHeight: 1030,
    auxWidth: 825,
    initialTabs: [
      { id: 'file__README.md', content: { type: 'fileView', fileView: { fileUri: 'file:///README.md' } } },
      { id: 'sidecar__usage-monitor/panel__/', content: { type: 'sidecarView', sidecarView: { sidecarId: 'usage-monitor/panel', url: 'plugin://usage-monitor/panel/' } } },
    ],
    initialTerminals: [
      { terminalId: 'term-1', title: 'bash' },
    ],
  });
  try {
    env.api.sync({ auxSplit: 'on' });
    env.flushRaf();

    // 1. User is on Usage Monitor (NOT index 0 file__README.md!), opens a new terminal tab and is on it,
    //    then drags that terminal tab down to split ->
    //    (a) Top pane MUST fall back to Usage Monitor (last visited tab, NOT file__README.md and NOT New Tab!),
    //    (b) Initial ratio MUST size Top pane for Usage Monitor's full Live Overview (~688 / 1030 = ~0.668, not 0.5)!
    env.reduxStore.dispatch({
      type: 'sidePanelV2/setActiveTab',
      payload: { panelScope: { kind: 'cascadeId', cascadeId: 'conv-ux' }, tabId: 'sidecar__usage-monitor/panel__/' },
    });
    env.reduxStore.dispatch({
      type: 'sidePanelV2/setActiveTab',
      payload: { panelScope: { kind: 'cascadeId', cascadeId: 'conv-ux' }, tabId: 'terminal__term-1' },
    });

    env.api.split({ tabId: 'terminal__term-1', fromPane: 'top', position: 'bottom' });
    env.flushRaf();

    const st1 = env.reduxStore.getState().sidePanelV2;
    assert.equal(
      st1.conversationPanes['conv-ux'].activeTabId,
      'sidecar__usage-monitor/panel__/',
      'dragging active terminal tab must fall back to last visited tab (Usage Monitor), not tabs[0] or New Tab'
    );
    assert.equal(env.api.getState().active, true);
    assert.ok(
      env.api.getState().ratio >= 0.64 && env.api.getState().ratio <= 0.70,
      `expected Usage Monitor Live Overview ratio ~0.668 on 1030px sidebar, got ${env.api.getState().ratio}`
    );

    // 2. Opening a second tab in the Bottom Pane (even when host YU() dispatches setContent/openNewTabView
    //    targeting primaryScope!) must open in Bottom Pane and leave Top Pane untouched on Usage Monitor!
    const botScopeKey = 'ag-aux-b::cascadeId:conv-ux';
    const botPaneEl = env.openContainer.querySelector('[data-ag-ss-pane="bottom"]');
    assert.ok(botPaneEl, 'bottom pane DOM should exist');
    // Simulate user clicking '+' inside Bottom Pane
    env.fireDocEvent('pointerdown', { button: 0, target: botPaneEl, clientX: 900, clientY: 720 });
    // Host '+' handler dispatches openNewTabView targeting primaryScope -> must rewrite to bottomScope
    env.reduxStore.dispatch({
      type: 'sidePanelV2/openNewTabView',
      payload: { panelScope: { kind: 'cascadeId', cascadeId: 'conv-ux' } },
    });
    assert.equal(env.reduxStore.getState().sidePanelV2.conversationPanes[botScopeKey].activeTabId, 'newTab__empty');
    assert.equal(env.reduxStore.getState().sidePanelV2.conversationPanes['conv-ux'].activeTabId, 'sidecar__usage-monitor/panel__/');

    // Host New Tab picker (e.g., Open File / Review) dispatches setContent targeting primaryScope -> must rewrite to bottomScope!
    env.reduxStore.dispatch({
      type: 'sidePanelV2/setContent',
      payload: {
        panelScope: { kind: 'cascadeId', cascadeId: 'conv-ux' },
        tabId: 'file__src/app.ts',
        content: { type: 'fileView', fileView: { fileUri: 'file:///src/app.ts' } },
        keepOpen: true,
        background: false,
      },
    });
    const st2 = env.reduxStore.getState().sidePanelV2;
    assert.ok(
      st2.conversationPanes[botScopeKey].tabs.some((t) => t.id === 'file__src/app.ts'),
      'second tab opened from bottom pane must land in bottom pane'
    );
    assert.equal(st2.conversationPanes[botScopeKey].activeTabId, 'file__src/app.ts');
    assert.ok(
      !st2.conversationPanes['conv-ux'].tabs.some((t) => t.id === 'file__src/app.ts'),
      'second tab opened from bottom pane must NOT open in top pane'
    );
    assert.equal(st2.conversationPanes['conv-ux'].activeTabId, 'sidecar__usage-monitor/panel__/');

    // 3. Dragging that newly created active tab (file__src/app.ts) from Bottom -> Top while on it
    //    must make Bottom Pane fall back to the last tab the user was on (terminal__term-1), NOT New Tab!
    env.api.moveTab('file__src/app.ts', 'bottom', 'top');
    env.flushRaf();
    const st3 = env.reduxStore.getState().sidePanelV2;
    assert.equal(
      st3.conversationPanes[botScopeKey].activeTabId,
      'terminal__term-1',
      'dragging active new tab out of bottom pane must fall back to previous terminal tab, not New Tab'
    );
    assert.equal(st3.conversationPanes['conv-ux'].activeTabId, 'file__src/app.ts');
  } finally {
    env.api.destroy();
  }
});

test('efficiency invariants: zero idle pointermove listeners, zero tab-click reflow, zero focus localStorage I/O, non-inherited flex-basis, and React stability', () => {
  const env = mountAuxSplitSandbox({
    cascadeId: 'conv-eff',
    initialTabs: [
      { id: 'file__a.js', content: { type: 'fileView', fileView: { fileUri: 'file:///a.js' } } },
      { id: 'file__b.js', content: { type: 'fileView', fileView: { fileUri: 'file:///b.js' } } },
      { id: 'review', content: { type: 'reviewChanges', reviewChanges: { cascadeId: 'conv-eff' } } },
    ],
    initialTerminals: [
      { terminalId: 'term-1', title: 'bash' },
    ],
  });
  try {
    env.api.sync({ auxSplit: 'on' });
    env.flushRaf();

    // 1. Dynamic drag listeners: ZERO idle pointermove/pointerup/dragstart listeners on document!
    assert.equal((env.docListeners.get('pointermove') || []).length, 0, 'must have 0 idle pointermove listeners');
    assert.equal((env.docListeners.get('pointerup') || []).length, 0, 'must have 0 idle pointerup listeners');
    assert.equal((env.docListeners.get('dragstart') || []).length, 0, 'must have 0 idle dragstart listeners');

    // 2. Normal tab click (pointerdown + pointerup without crossing threshold) causes ZERO getBoundingClientRect reflows
    const tabBtn = env.topPaneDom.scroller.querySelector('button[data-tab-id="file__a.js"]');
    const tabWrap = tabBtn.parentNode;
    let gcrCalls = 0;
    const origTabGcr = tabWrap.getBoundingClientRect.bind(tabWrap);
    tabWrap.getBoundingClientRect = () => { gcrCalls += 1; return origTabGcr(); };

    env.fireDocEvent('pointerdown', { target: tabBtn, clientX: 880, clientY: 20 });
    assert.equal((env.docListeners.get('pointermove') || []).length, 1, 'drag listener binds while pointer is down on tab');
    env.fireDocEvent('pointerup', { target: tabBtn, clientX: 880, clientY: 20 });
    assert.equal((env.docListeners.get('pointermove') || []).length, 0, 'drag listener unbinds immediately after pointerup');
    assert.equal(gcrCalls, 0, 'normal tab click must not call getBoundingClientRect()');
    tabWrap.getBoundingClientRect = origTabGcr;

    // 3. Split and verify React referential stability + shouldComponentUpdate isolation
    env.api.split({ tabId: 'review', fromPane: 'top', position: 'bottom' });
    env.flushRaf();

    const p1 = env.getRenderedProviders();
    assert.equal(p1.router.navigate, p1.router.navigate, 'router.navigate must be referentially stable');
    assert.equal(p1.router.__store.get, p1.router.__store.get, 'router.__store.get must be referentially stable');
    assert.equal(p1.terminalStore.createTerminal, p1.terminalStore.createTerminal, 'terminalStore.createTerminal must be referentially stable');
    assert.equal(p1.terminalStore.processesById.values, p1.terminalStore.processesById.values, 'terminalStore.processesById.values must be referentially stable');
    const bScope1 = env.api._buildBottomScope('cascadeId:conv-eff', { kind: 'cascadeId', cascadeId: 'conv-eff' });
    const bScope2 = env.api._buildBottomScope('cascadeId:conv-eff', { kind: 'cascadeId', cascadeId: 'conv-eff' });
    assert.equal(bScope1, bScope2, 'buildBottomScope must return memoized stable object reference');
    assert.equal(typeof env.api._AuxSplitController.prototype.shouldComponentUpdate, 'function');

    // 4. Sash drag writes direct non-inherited flex-basis on topPane (ZERO inherited CSS vars on openContainer!)
    let parentVarWrites = 0;
    const origOpenSetProp = env.openContainer.style.setProperty;
    env.openContainer.style.setProperty = (k, v) => {
      if (String(k).startsWith('--ag-ss-')) parentVarWrites += 1;
      return origOpenSetProp(k, v);
    };
    const sash = env.getSashEl();
    sash.dispatchEvent({ type: 'pointerdown', button: 0, target: sash, clientY: 380, preventDefault() {}, stopPropagation() {} });
    assert.equal((env.docListeners.get('pointermove') || []).length, 1, 'drag listener binds during sash drag');
    for (let i = 0; i < 40; i += 1) {
      env.fireDocEvent('pointermove', { clientY: 260 + i * 3 });
      env.flushRaf();
    }
    env.fireDocEvent('pointerup', { clientY: 380 });
    assert.equal((env.docListeners.get('pointermove') || []).length, 0, 'drag listener unbinds after sash drag');
    assert.equal(parentVarWrites, 0, 'sash drag must never write inherited --ag-ss-* custom properties on parent container');
    assert.ok(env.topPaneDom.scopeEl.style.getPropertyValue('flex-basis'), 'top pane receives direct non-inherited flex-basis');

    // 5. Pane focus switches do ZERO synchronous localStorage reads/writes (flushed cleanly on destroy)
    let lsGets = 0;
    let lsSets = 0;
    const origGet = env.localStorage.getItem.bind(env.localStorage);
    const origSet = env.localStorage.setItem.bind(env.localStorage);
    env.localStorage.getItem = (k) => { lsGets += 1; return origGet(k); };
    env.localStorage.setItem = (k, v) => { lsSets += 1; return origSet(k, v); };

    const botPane = env.getBottomPaneDom();
    for (let i = 0; i < 20; i += 1) {
      env.fireDocEvent('pointerdown', { target: i % 2 === 0 ? env.topPaneDom.bodyEl : botPane.bodyEl, clientX: 900, clientY: i % 2 === 0 ? 100 : 500 });
    }
    assert.equal(lsGets, 0, 'focus switches must not read localStorage');
    assert.equal(lsSets, 0, 'focus switches must defer localStorage writes');

    // 6. CSS omits expensive per-frame backdrop-filter on drop zone and moving drag ghost
    const cssSrc = fs.readFileSync(path.resolve(__dirname, '../prism/style.css'), 'utf8');
    const auxCssStart = cssSrc.indexOf('/* Right Sidebar Standalone Two-Pane Multitasking (aux-split.js) */');
    assert.ok(auxCssStart > 0);
    const auxCss = cssSrc.slice(auxCssStart);
    assert.equal(auxCss.includes('backdrop-filter'), false, 'aux-split drag overlays must not trigger GPU backdrop-filter readbacks');
    assert.ok(auxCss.includes('height:12px !important'), 'sash must occupy a real 12px flex band so sidecar iframes cannot occlude its hit zone');
    assert.ok(auxCss.includes('z-index:200 !important'), 'sash must sit above pane stacking contexts');
  } finally {
    env.api.destroy();
  }
});

test('sash capture-phase grab, pointer capture, fast-flick commit, and Usage Monitor 2/3 magnetic snap', () => {
  const env = mountAuxSplitSandbox({
    cascadeId: 'conv-sash-um',
    auxHeight: 1024,
    auxWidth: 665,
    initialTabs: [
      { id: 'sidecar__usage-monitor/panel__/', content: { type: 'sidecarView', sidecarView: { sidecarId: 'usage-monitor/panel', url: 'plugin://usage-monitor/panel/' } } },
    ],
  });
  try {
    // Mount a mock sidecar iframe slot where #app has full-height scrollHeight=960
    // while the actual Live Overview content (.overview-modules-host) ends at y=636px!
    const slot = env.document.createElement('div');
    slot.setAttribute('data-testid', 'sidecar-iframe-slot');
    slot.setAttribute('data-sidecar-id', 'usage-monitor/panel');
    const iframe = env.document.createElement('iframe');
    iframe.contentDocument = {
      body: { scrollHeight: 960 },
      scrollingElement: { scrollTop: 0, scrollHeight: 960 },
      querySelector(sel) {
        if (sel.includes('overview-modules-host')) {
          return { getBoundingClientRect: () => ({ top: 104, bottom: 636, height: 532 }) };
        }
        return { scrollHeight: 960 };
      },
    };
    slot.appendChild(iframe);
    env.topPaneDom.bodyEl.appendChild(slot);

    env.api.sync({ auxSplit: 'on' });
    env.flushRaf();

    // 1. Splitting from Usage Monitor must measure .overview-modules-host (636 + 40 + 8 = 684px)
    //    and snap cleanly onto the 2/3 magnetic detent (0.667), NOT 0.73+!
    env.api.split({ position: 'bottom' });
    env.flushRaf();
    assert.equal(env.api.getState().ratio, 0.667, 'Usage Monitor split must snap to exact 2/3 magnetic detent right beneath cards');

    // 2. Capture-phase pointerdown on sash via document listener acquires pointer capture
    //    and fast-flick pointermove + pointerup (before rAF ticks!) commits the final position!
    const sash = env.getSashEl();
    assert.ok(sash);
    sash.setRect({ left: 856, right: 1521, top: 676, bottom: 688, width: 665, height: 12 });
    let capturedId = null;
    let releasedId = null;
    sash.setPointerCapture = (id) => { capturedId = id; };
    sash.releasePointerCapture = (id) => { releasedId = id; };

    // Grab near the upper edge of the 12px sash band (clientY = 678, 4px above center)
    env.fireDocEvent('pointerdown', { target: sash, button: 0, pointerId: 7, clientY: 678 });
    assert.equal(capturedId, 7, 'capture-phase sash grab must call setPointerCapture');
    assert.equal(env.api.getDebugState().draggingSash, true);

    // Move so sash center lands at 50% (center = 512, grab point = 508) and immediately release WITHOUT calling flushRaf()!
    env.fireDocEvent('pointermove', { target: sash, pointerId: 7, pointerType: 'mouse', buttons: 1, clientY: 508 });
    env.fireDocEvent('pointerup', { target: sash, pointerId: 7, clientY: 508 });
    assert.equal(releasedId, 7, 'finishSashDrag must release pointer capture');
    assert.equal(env.api.getDebugState().draggingSash, false);
    assert.equal(env.api.getState().ratio, 0.5, 'fast sash flick must flush pendingY before commit instead of snapping back');
  } finally {
    env.api.destroy();
  }
});
