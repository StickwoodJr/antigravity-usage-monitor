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
import { normalizeFullSettings } from '../backend/config.mjs';
import { buildPrismChannel1Expression } from '../prism/prism-bundler.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PINNED_TABS_PATH = path.resolve(__dirname, '../prism/pinned-tabs.js');
const EFF_BRIDGE_PATH = path.resolve(__dirname, '../prism/efficiency-compare-bridge.js');

function createStorageMock() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(String(k), String(v)); },
    removeItem(k) { map.delete(k); },
    clear() { map.clear(); },
  };
}

function mountPinnedTabsSandbox({
  host = '127.0.0.1:45929',
  pathname = '/c/11111111-1111-4111-8111-111111111111',
  sidebarExpanded = true,
  initialStorage = null,
} = {}) {
  const { body, document, docListeners } = createMockDom({
    onCreateElement(node) {
      node.dataset = {};
      node.click = () => {
        node.dispatchEvent({
          type: 'click',
          button: 0,
          target: node,
          preventDefault() {},
          stopPropagation() {},
          stopImmediatePropagation() {},
        });
      };
      node.cloneNode = () => node;
    },
  });

  // Main column + titlebar tree matching Antigravity 2.0 DOM structure
  const hostCol = document.createElement('div');
  hostCol.className = 'flex-1 flex flex-col min-w-0 min-h-0 browser-hole-opaque';
  hostCol.setRect({ left: sidebarExpanded ? 257 : 1, right: 1000, top: 0, bottom: 800, width: sidebarExpanded ? 743 : 999, height: 800 });

  const tbWrap = document.createElement('div');
  tbWrap.className = 'shrink-0';
  tbWrap.setRect({ left: sidebarExpanded ? 257 : 1, right: 1000, top: 0, bottom: 40, width: sidebarExpanded ? 743 : 999, height: 40 });

  const titlebar = document.createElement('div');
  titlebar.className = 'flex w-full min-w-0 select-none items-center justify-between overflow-hidden @container/titlebar';
  titlebar.setRect({ left: sidebarExpanded ? 257 : 1, right: 1000, top: 0, bottom: 40, width: sidebarExpanded ? 743 : 999, height: 40 });

  const bcProj = document.createElement('span');
  bcProj.setAttribute('data-testid', 'breadcrumb-segment');
  bcProj.textContent = 'Usage Monitor';
  const bcTitle = document.createElement('span');
  bcTitle.setAttribute('data-testid', 'breadcrumb-segment');
  bcTitle.textContent = 'Fix Fullscreen Message Box UI';
  titlebar.appendChild(bcProj);
  titlebar.appendChild(bcTitle);
  tbWrap.appendChild(titlebar);

  const convView = document.createElement('div');
  convView.setAttribute('data-testid', 'conversation-view');
  convView.setAttribute('data-cascade-id', '11111111-1111-4111-8111-111111111111');

  hostCol.appendChild(tbWrap);
  hostCol.appendChild(convView);
  body.appendChild(hostCol);

  // Floating top-left overlay controls cluster
  const overlayCluster = document.createElement('div');
  overlayCluster.className = 'absolute left-0 top-0 flex items-center shrink-0 z-50';
  overlayCluster.setRect({ left: 0, right: 200, top: 0, bottom: 40, width: 200, height: 40 });
  const sbToggle = document.createElement('button');
  sbToggle.setAttribute('data-testid', 'sidebar-toggle');
  overlayCluster.appendChild(sbToggle);
  body.appendChild(overlayCluster);

  // Sidebar with project header + 2 conversation rows
  const sidebarSplit = document.createElement('div');
  sidebarSplit.setAttribute('data-testid', 'sidebar-split');
  const sbPane = document.createElement('div');
  const projGroup = document.createElement('div');
  const projHeader = document.createElement('button');
  projHeader.setAttribute('data-testid', 'project-header');
  projHeader.textContent = 'Usage Monitor';
  projGroup.appendChild(projHeader);

  const navCalls = [];
  const rowClickCalls = [];
  const locationObj = { host, pathname, search: '?useWebSocket=false', href: `https://${host}${pathname}?useWebSocket=false` };

  const makeSidebarRow = (id, title) => {
    const row = document.createElement('div');
    row.setAttribute('data-testid', 'conversation-row-sidebar');
    row.setAttribute('href', `/c/${id}`);
    const lbl = document.createElement('span');
    lbl.className = 'truncate';
    lbl.textContent = title;
    row.appendChild(lbl);
    row.addEventListener('click', () => {
      rowClickCalls.push(id);
      locationObj.pathname = `/c/${id}`;
      locationObj.href = `https://${host}/c/${id}${locationObj.search}`;
      convView.setAttribute('data-cascade-id', id);
    });
    return row;
  };
  const row1 = makeSidebarRow('11111111-1111-4111-8111-111111111111', 'Fix Fullscreen Message Box UI');
  const row2 = makeSidebarRow('22222222-2222-4222-8222-222222222222', 'Improve Quota Table Spacing');
  projGroup.appendChild(row1);
  projGroup.appendChild(row2);
  sbPane.appendChild(projGroup);
  sidebarSplit.appendChild(sbPane);
  body.appendChild(sidebarSplit);

  const localStorage = initialStorage || createStorageMock();
  const winListeners = new Map();

  const windowObj = {
    document,
    location: locationObj,
    localStorage,
    history: {
      pushState(_st, _title, url) {
        navCalls.push(url);
        const u = new URL(url, `https://${host}`);
        locationObj.pathname = u.pathname;
        locationObj.search = u.search;
        locationObj.href = u.href;
        const m = u.pathname.match(/\/c\/([0-9a-f-]{36})/i);
        if (m) convView.setAttribute('data-cascade-id', m[1]);
        else convView.removeAttribute('data-cascade-id');
      },
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = winListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchEvent(ev) {
      for (const fn of [...(winListeners.get(ev.type) || [])]) fn(ev);
    },
  };

  const sandbox = {
    globalThis: null,
    window: windowObj,
    document,
    location: locationObj,
    localStorage,
    URLSearchParams,
    PopStateEvent: class PopStateEvent { constructor(type) { this.type = type; } },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  sandbox.globalThis = sandbox;
  windowObj.globalThis = sandbox;

  const code = fs.readFileSync(PINNED_TABS_PATH, 'utf8');
  vm.runInNewContext(code, sandbox, { filename: 'pinned-tabs.js' });

  return {
    api: sandbox.__agPrismPinnedTabs,
    document,
    hostCol,
    titlebar,
    convView,
    bcTitle,
    projGroup,
    row1,
    row2,
    sbPane,
    localStorage,
    locationObj,
    navCalls,
    rowClickCalls,
    docListeners,
  };
}

test('prismPinnedTabs defaults to on and normalizes across backend schema & runtime config', () => {
  const defs = normalizeFullSettings({});
  assert.equal(defs.prismPinnedTabs, 'on');

  const offSettings = normalizeFullSettings({ prismPinnedTabs: 'off' });
  assert.equal(offSettings.prismPinnedTabs, 'off');

  const rtOn = mapSettingsToPrismRuntimeConfig(defs);
  assert.equal(rtOn.pinnedTabs, 'on');

  const rtOff = mapSettingsToPrismRuntimeConfig(offSettings);
  assert.equal(rtOff.pinnedTabs, 'off');

  assert.deepEqual(mapPrismPatchToSettingsPatch({ pinnedTabs: 'off' }), { prismPinnedTabs: 'off' });
  assert.deepEqual(mapPrismPatchToSettingsPatch({ pinnedTabs: 'on' }), { prismPinnedTabs: 'on' });
});

test('prism-bundler compiles pinned-tabs.js into Channel 1 cleanly', () => {
  const workDir = mkdtempSync(path.join(tmpdir(), 'ag-prism-pt-'));
  const cachePath = path.join(workDir, '.prism-bundle-cache.json');
  try {
    const ch1 = buildPrismChannel1Expression(
      { palette: 'obsidian', lightPreset: 'crystal', accentTone: 'cobalt', mascot: 'off', wallpaperEnabled: false, language: 'en' },
      { cachePath, forceRecompile: true }
    );
    assert.match(ch1.expression, /__agPrismPinnedTabs/);
    assert.doesNotThrow(() => new vm.Script(ch1.expression));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('pinned-tabs manages pin/unpin/reorder, Option A behavior, in-place sidebar stars, and scope isolation', () => {
  const sharedStorage = createStorageMock();
  const env = mountPinnedTabsSandbox({ initialStorage: sharedStorage });

  try {
    env.api.sync({ pinnedTabs: 'on' });

    // Initially 0 pinned tabs -> auto-collapsed (data-empty="1"), titlebar unmarked
    let bar = env.document.getElementById('ag-prism-pinned-tabs');
    assert.ok(bar, 'Pinned tabs bar should mount before titlebar wrapper');
    assert.equal(env.hostCol.children[0], bar);
    assert.equal(bar.getAttribute('data-empty'), '1');
    assert.equal(env.titlebar.getAttribute('data-ag-pt-active'), null);

    // Clicking star button on sidebar row 2 pins ONLY to top bar without moving sidebar DOM order
    const starBtn2 = env.row2.querySelector('.ag-pt-star-btn');
    assert.ok(starBtn2, 'Sidebar row 2 should receive in-place star button');
    assert.equal(starBtn2.getAttribute('data-starred'), 'false');
    starBtn2.click();
    env.api.refresh();

    assert.equal(env.api.getTabs().length, 1);
    assert.equal(env.projGroup.children[1], env.row1, 'Sidebar row 1 must stay in-place');
    assert.equal(env.projGroup.children[2], env.row2, 'Sidebar row 2 must stay in-place');
    assert.equal(starBtn2.getAttribute('data-starred'), 'true');

    // Option A: row 1 is active chat (unstarred), row 2 is pinned -> no active tab, Pin current shown
    bar = env.document.getElementById('ag-prism-pinned-tabs');
    assert.equal(bar.getAttribute('data-empty'), '0');
    assert.equal(env.titlebar.getAttribute('data-ag-pt-active'), '1');
    let tabsEls = bar.querySelectorAll('.ag-pt-tab');
    assert.equal(tabsEls.length, 1);
    assert.equal(tabsEls[0].getAttribute('data-active'), '0');

    const pinCurrentBtn = bar.querySelector('.ag-pt-pin-current');
    assert.ok(pinCurrentBtn, 'Option A must show Pin current when viewing an unstarred chat');

    // Clicking Pin current pins row 1, marks it active, and hides Pin current
    pinCurrentBtn.click();
    env.api.refresh();

    assert.equal(env.api.getTabs().length, 2);
    tabsEls = bar.querySelectorAll('.ag-pt-tab');
    assert.equal(tabsEls.length, 2);
    assert.equal(tabsEls[0].getAttribute('data-active'), '0');
    assert.equal(tabsEls[1].getAttribute('data-active'), '1');
    assert.equal(bar.querySelector('.ag-pt-pin-current'), null);

    // Reorder tabs & verify persistence + deduplication
    env.api.pinTab({ id: '11111111-1111-4111-8111-111111111111', title: 'Duplicate' });
    assert.equal(env.api.getTabs().length, 2);
    env.api.reorderTab(1, 0);
    env.api.refresh();
    assert.deepEqual(
      Array.from(env.api.getTabs(), (t) => t.id),
      ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']
    );

    // Clicking second tab delegates to mounted sidebar row click when available
    bar.querySelectorAll('.ag-pt-tab')[1].click();
    env.api.refresh();
    assert.deepEqual(env.rowClickCalls, ['22222222-2222-4222-8222-222222222222']);
    assert.equal(env.locationObj.pathname, '/c/22222222-2222-4222-8222-222222222222');
    assert.equal(bar.querySelectorAll('.ag-pt-tab')[1].getAttribute('data-active'), '1');

    // Collapsed / unmounted sidebar row falls back to history.pushState preserving useWebSocket
    env.projGroup.removeChild(env.row1);
    bar.querySelectorAll('.ag-pt-tab')[0].click();
    env.api.refresh();
    assert.equal(env.locationObj.pathname, '/c/11111111-1111-4111-8111-111111111111');
    assert.equal(env.navCalls[0], '/c/11111111-1111-4111-8111-111111111111?useWebSocket=false');
    assert.equal(bar.querySelectorAll('.ag-pt-tab')[0].getAttribute('data-active'), '1');
    env.projGroup.insertBefore(env.row1, env.row2);

    // Middle-click unpins tab cleanly
    bar.querySelectorAll('.ag-pt-tab')[0].dispatchEvent({
      type: 'auxclick',
      button: 1,
      preventDefault() {},
      stopPropagation() {},
    });
    env.api.refresh();
    assert.equal(env.api.getTabs().length, 1);

    // Unpinning last tab auto-collapses bar back to empty
    env.api.unpinTab('22222222-2222-4222-8222-222222222222');
    env.api.refresh();
    assert.equal(bar.getAttribute('data-empty'), '1');
    assert.equal(env.titlebar.getAttribute('data-ag-pt-active'), null);

    // Re-pin 1 tab then verify collapsed sidebar left inset calculation
    env.api.pinTab({ id: '11111111-1111-4111-8111-111111111111', title: 'Tab One' });
    env.hostCol.setRect({ left: 1, right: 1000, top: 0, bottom: 800, width: 999, height: 800 });
    env.api.refresh();
    assert.equal(bar.style.getPropertyValue('--ag-pt-left-inset'), '199px');

    // Verify host scope isolation (SSH window has independent pinned list)
    const sshEnv = mountPinnedTabsSandbox({
      host: '127.0.0.1:44535',
      initialStorage: sharedStorage,
    });
    sshEnv.api.sync({ pinnedTabs: 'on' });
    assert.equal(sshEnv.api.getTabs().length, 0);
    sshEnv.api.destroy();

    // Destroy cleans up DOM cleanly
    env.api.destroy();
    assert.equal(env.document.getElementById('ag-prism-pinned-tabs'), null);
    assert.equal(env.document.querySelectorAll('.ag-pt-star-btn').length, 0);
    assert.equal(env.titlebar.getAttribute('data-ag-pt-active'), null);
  } finally {
    env.api.destroy();
  }
});

test('pinned-tabs reuses tab DOM nodes in place, updates active state optimistically, skips same-tab clicks, and preloads on hover', () => {
  const env = mountPinnedTabsSandbox();
  const routerNavCalls = [];
  const routerPreloadCalls = [];
  const mockRouter = {
    parseLocation() { return {}; },
    navigate(opts) {
      // Simulate async router transition: do NOT mutate location/data-cascade-id synchronously
      routerNavCalls.push(opts);
    },
    preloadRoute(opts) {
      routerPreloadCalls.push(opts);
      return Promise.resolve();
    },
  };
  // Attach mock TanStack Router via React fiber context on conversation-view
  env.convView.__reactFiber$test = {
    return: null,
    dependencies: { firstContext: { memoizedValue: mockRouter, next: null } },
  };

  try {
    env.api.sync({ pinnedTabs: 'on' });
    env.api.pinTab({ id: '11111111-1111-4111-8111-111111111111', title: 'Conv One', project: 'Usage Monitor' });
    env.api.pinTab({ id: '22222222-2222-4222-8222-222222222222', title: 'Conv Two', project: 'Usage Monitor' });
    env.api.refresh();

    const bar = env.document.getElementById('ag-prism-pinned-tabs');
    const [tab1Before, tab2Before] = bar.querySelectorAll('.ag-pt-tab');
    assert.ok(tab1Before && tab2Before);
    assert.equal(tab1Before.getAttribute('data-active'), '1');
    assert.equal(tab2Before.getAttribute('data-active'), '0');

    // Multiple refreshes must reuse the exact same DOM node instances
    env.api.refresh();
    env.api.refresh();
    const [tab1AfterRefresh, tab2AfterRefresh] = bar.querySelectorAll('.ag-pt-tab');
    assert.strictEqual(tab1AfterRefresh, tab1Before, 'Tab 1 DOM node must be reused across refresh');
    assert.strictEqual(tab2AfterRefresh, tab2Before, 'Tab 2 DOM node must be reused across refresh');

    // Clicking the already-active tab must be a no-op (no router.navigate call)
    tab1Before.click();
    assert.equal(routerNavCalls.length, 0, 'Same-tab click must not invoke router.navigate');

    // Hovering inactive tab preloads its route (deduped); hovering active tab does not
    tab1Before.dispatchEvent({ type: 'pointerenter', target: tab1Before });
    assert.equal(routerPreloadCalls.length, 0, 'Hovering active tab must not call preloadRoute');
    tab2Before.dispatchEvent({ type: 'pointerenter', target: tab2Before });
    tab2Before.dispatchEvent({ type: 'pointerenter', target: tab2Before });
    assert.equal(routerPreloadCalls.length, 1, 'Hovering inactive tab should call preloadRoute once within TTL');
    assert.equal(routerPreloadCalls[0].to, '/c/22222222-2222-4222-8222-222222222222');

    // Clicking tab 2 must flip active visual state SYNCHRONOUSLY before async router completes
    tab2Before.click();
    assert.equal(routerNavCalls.length, 1);
    assert.equal(routerNavCalls[0].to, '/c/22222222-2222-4222-8222-222222222222');
    assert.equal(tab2Before.getAttribute('data-active'), '1', 'Clicked tab must become active synchronously');
    assert.equal(tab2Before.getAttribute('aria-selected'), 'true');
    assert.equal(tab1Before.getAttribute('data-active'), '0', 'Previous tab must deactivate synchronously');

    // Mid-transition refresh before DOM route updates must preserve optimistic active tab without flicker
    env.api.refresh();
    const [tab1Mid, tab2Mid] = bar.querySelectorAll('.ag-pt-tab');
    assert.strictEqual(tab1Mid, tab1Before, 'Tab 1 DOM node must be reused during switch');
    assert.strictEqual(tab2Mid, tab2Before, 'Tab 2 DOM node must be reused during switch');
    assert.equal(tab2Mid.getAttribute('data-active'), '1', 'Optimistic active state must hold until route commits');

    // Once route commits, active state stays on tab 2 and clicking tab 2 again is a no-op
    env.locationObj.pathname = '/c/22222222-2222-4222-8222-222222222222';
    env.convView.setAttribute('data-cascade-id', '22222222-2222-4222-8222-222222222222');
    env.api.refresh();
    tab2Mid.click();
    assert.equal(routerNavCalls.length, 1, 'Clicking newly active tab must be a no-op');
  } finally {
    env.api.destroy();
  }
});

test('efficiency-compare-bridge: injects sidebar context menu action, renders dot markers, opens right-sidebar tab, and syncs via postMessage without touching pinned-tabs', () => {
  const { body, document } = createMockDom({
    onCreateElement(node) {
      node.dataset = {};
      node.click = () => {
        node.dispatchEvent({
          type: 'click',
          button: 0,
          target: node,
          preventDefault() {},
          stopPropagation() {},
          stopImmediatePropagation() {},
        });
      };
      node.cloneNode = () => node;
    },
  });

  const EFF_BRIDGE_PATH = path.resolve(__dirname, '../prism/efficiency-compare-bridge.js');
  const hostCol = document.createElement('div');
  hostCol.setRect({ left: 260, right: 1000, top: 0, bottom: 800, width: 740, height: 800 });
  const tbWrap = document.createElement('div');
  const titlebar = document.createElement('div');
  titlebar.className = 'flex w-full items-center @container/titlebar';
  titlebar.setRect({ left: 260, right: 1000, top: 0, bottom: 40, width: 740, height: 40 });
  tbWrap.appendChild(titlebar);
  const convView = document.createElement('div');
  convView.setAttribute('data-testid', 'conversation-view');
  convView.setAttribute('data-cascade-id', '11111111-1111-4111-8111-111111111111');
  hostCol.appendChild(tbWrap);
  hostCol.appendChild(convView);
  body.appendChild(hostCol);

  // Mock right-sidebar tablist with Usage Monitor (active) + Usage Efficiency (inactive) and two sidecar iframes
  const rightPane = document.createElement('div');
  const rightTablist = document.createElement('div');
  rightTablist.setAttribute('role', 'tablist');
  const monitorTab = document.createElement('button');
  monitorTab.setAttribute('role', 'tab');
  monitorTab.setAttribute('aria-selected', 'true');
  monitorTab.textContent = 'Usage Monitor';
  const effSidebarTab = document.createElement('button');
  effSidebarTab.setAttribute('role', 'tab');
  effSidebarTab.setAttribute('aria-selected', 'false');
  effSidebarTab.textContent = 'Usage Efficiency';
  let effSidebarTabClicks = 0;
  effSidebarTab.addEventListener('click', () => {
    effSidebarTabClicks += 1;
    monitorTab.setAttribute('aria-selected', 'false');
    effSidebarTab.setAttribute('aria-selected', 'true');
  });
  rightTablist.appendChild(monitorTab);
  rightTablist.appendChild(effSidebarTab);
  rightPane.appendChild(rightTablist);

  const effIframeMsgs = [];
  const monitorIframeMsgs = [];
  const effIframeWin = {
    postMessage(payload, targetOrigin) {
      effIframeMsgs.push({ payload, targetOrigin });
    },
  };
  const monitorIframeWin = {
    postMessage(payload, targetOrigin) {
      monitorIframeMsgs.push({ payload, targetOrigin });
    },
  };
  const effIframe = document.createElement('iframe');
  effIframe.setAttribute('data-testid', 'sidecar-iframe');
  effIframe.setAttribute('src', 'plugin://usage-monitor/efficiency');
  effIframe.contentWindow = effIframeWin;
  const monitorIframe = document.createElement('iframe');
  monitorIframe.setAttribute('data-testid', 'sidecar-iframe');
  monitorIframe.setAttribute('src', 'plugin://usage-monitor/');
  monitorIframe.contentWindow = monitorIframeWin;
  rightPane.appendChild(monitorIframe);
  rightPane.appendChild(effIframe);
  body.appendChild(rightPane);

  const sidebarSplit = document.createElement('div');
  sidebarSplit.setAttribute('data-testid', 'sidebar-split');
  const makeRow = (id, title) => {
    const row = document.createElement('div');
    row.setAttribute('data-testid', 'conversation-row-sidebar');
    row.setAttribute('href', `/c/${id}`);
    const lbl = document.createElement('span');
    lbl.className = 'truncate';
    lbl.textContent = title;
    const trigger = document.createElement('button');
    trigger.setAttribute('aria-haspopup', 'menu');
    row.appendChild(lbl);
    row.appendChild(trigger);
    return { row, trigger };
  };
  const r1 = makeRow('11111111-1111-4111-8111-111111111111', 'Alpha Conversation');
  const r2 = makeRow('22222222-2222-4222-8222-222222222222', 'Beta Conversation');
  sidebarSplit.appendChild(r1.row);
  sidebarSplit.appendChild(r2.row);
  body.appendChild(sidebarSplit);

  const localStorage = createStorageMock();
  const winListeners = new Map();
  const overlayCalls = [];
  const mutObservers = [];
  const pendingTimeouts = new Map();
  let nextTimerId = 1;
  const locationObj = {
    host: '127.0.0.1:45929',
    pathname: '/c/11111111-1111-4111-8111-111111111111',
    search: '',
    href: 'https://127.0.0.1:45929/c/11111111-1111-4111-8111-111111111111',
  };

  class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }
  class MockKeyboardEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.key = init.key || '';
    }
  }
  class TrackedObserver {
    constructor(cb) {
      this.cb = cb;
      mutObservers.push(this);
    }
    observe() {}
    disconnect() {}
    emitAdded(node) {
      this.cb([{ addedNodes: [node] }]);
    }
  }

  const windowObj = {
    document,
    location: locationObj,
    localStorage,
    history: { pushState() {} },
    __AGUsageMonitorOverlay: {
      openEfficiencyComparison(payload) {
        overlayCalls.push({ fn: 'open', payload });
        return true;
      },
      closeEfficiencyComparison(payload) {
        overlayCalls.push({ fn: 'close', payload });
      },
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = winListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchEvent(ev) {
      for (const fn of [...(winListeners.get(ev.type) || [])]) fn(ev);
    },
  };

  const sandbox = {
    globalThis: null,
    window: windowObj,
    document,
    location: locationObj,
    localStorage,
    URLSearchParams,
    CustomEvent: MockCustomEvent,
    KeyboardEvent: MockKeyboardEvent,
    MutationObserver: TrackedObserver,
    PopStateEvent: class PopStateEvent { constructor(type) { this.type = type; } },
    setTimeout: (fn, delay = 0) => {
      if (delay <= 80) {
        fn();
        return 0;
      }
      const id = nextTimerId++;
      pendingTimeouts.set(id, fn);
      return id;
    },
    clearTimeout: (id) => {
      pendingTimeouts.delete(id);
    },
    setInterval: () => 1,
    clearInterval() {},
  };
  sandbox.globalThis = sandbox;
  windowObj.globalThis = sandbox;

  vm.runInNewContext(fs.readFileSync(EFF_BRIDGE_PATH, 'utf8'), sandbox, { filename: 'efficiency-compare-bridge.js' });
  vm.runInNewContext(fs.readFileSync(PINNED_TABS_PATH, 'utf8'), sandbox, { filename: 'pinned-tabs.js' });

  const effApi = sandbox.__agPrismEfficiencyCompare;
  const ptApi = sandbox.__agPrismPinnedTabs;
  try {
    effApi.sync();
    ptApi.sync({ pinnedTabs: 'on' });

    // Simulate clicking 3-dots trigger on row 2, then host opening context menu popup
    windowObj.dispatchEvent({
      type: 'pointerdown',
      button: 0,
      target: r2.trigger,
    });
    const menuPopup = document.createElement('div');
    menuPopup.setAttribute('data-testid', 'context-menu-popup');
    const renameItem = document.createElement('div');
    renameItem.setAttribute('role', 'menuitem');
    renameItem.textContent = 'Rename';
    const archiveItem = document.createElement('div');
    archiveItem.setAttribute('role', 'menuitem');
    archiveItem.textContent = 'Archive';
    menuPopup.appendChild(renameItem);
    menuPopup.appendChild(archiveItem);
    body.appendChild(menuPopup);
    for (const obs of mutObservers) obs.emitAdded(menuPopup);

    const injectedBtn = menuPopup.querySelector('.ag-eff-menu-item');
    assert.ok(injectedBtn, 'Context menu must receive Usage efficiency item');
    assert.equal(injectedBtn.getAttribute('data-ag-eff-cid'), '22222222-2222-4222-8222-222222222222');

    // Click Usage efficiency -> adds row 2, marks sidebar dot, focuses right-sidebar tab, posts command, never touches #ag-prism-pinned-tabs
    injectedBtn.click();
    ptApi.refresh();

    assert.equal(effApi.getItems().length, 1);
    assert.equal(effApi.getTabState().open, true);
    assert.equal(effApi.getTabState().active, true);
    assert.equal(effSidebarTabClicks, 1, 'Must click/focus right-sidebar Usage Efficiency tab');
    assert.ok(r2.row.querySelector('.ag-eff-compare-dot'), 'Row 2 must show compare color dot');

    const bar = document.getElementById('ag-prism-pinned-tabs');
    assert.equal(bar.getAttribute('data-empty'), '1', 'Pinned-tabs bar must remain empty when no conversations are pinned');
    assert.equal(bar.querySelector('.ag-pt-tab[data-eff-tab="1"]'), null, 'Must never render virtual Usage efficiency tab in pinned-tabs');

    assert.equal(effIframeMsgs.length, 1, 'Efficiency sidecar iframe must receive compare command');
    assert.equal(effIframeMsgs[0].payload.type, 'ag-usage:efficiency-compare-command');
    assert.equal(effIframeMsgs[0].payload.action, 'open');
    assert.equal(effIframeMsgs[0].payload.items.length, 1);
    assert.equal(effIframeMsgs[0].payload.items[0].id, '22222222-2222-4222-8222-222222222222');
    assert.ok(pendingTimeouts.size >= 1, 'Retry timers should be queued before ack');

    // Ack from efficiency iframe clears pending retries
    windowObj.dispatchEvent({
      type: 'message',
      source: effIframeWin,
      data: { type: 'ag-usage:efficiency-compare-ack', view: 'efficiency', count: 1 },
    });
    assert.equal(pendingTimeouts.size, 0, 'Ack from efficiency view must clear retry timers');

    // Ready message from newly booted iframe triggers host state replay
    const lateIframeMsgs = [];
    const lateIframeWin = {
      postMessage(payload) {
        lateIframeMsgs.push(payload);
      },
    };
    windowObj.dispatchEvent({
      type: 'message',
      source: lateIframeWin,
      data: { type: 'ag-usage-monitor:efficiency-ready', view: 'efficiency', items: [] },
    });
    assert.equal(lateIframeMsgs.length, 1);
    assert.equal(lateIframeMsgs[0].type, 'ag-usage:efficiency-compare-command');
    assert.equal(lateIframeMsgs[0].items.length, 1);

    // Reverse sync from efficiency iframe updates host localStorage, sidebar dots, and other iframes (without echoing to sender)
    const effMsgsBeforeSync = effIframeMsgs.length;
    const monMsgsBeforeSync = monitorIframeMsgs.length;
    windowObj.dispatchEvent({
      type: 'message',
      source: effIframeWin,
      data: {
        type: 'ag-usage:efficiency-compare-sync',
        view: 'efficiency',
        items: [
          { id: '11111111-1111-4111-8111-111111111111', title: 'Alpha Conversation', enabled: true, color: '#3b82f6' },
        ],
      },
    });
    assert.equal(effApi.getItems().length, 1);
    assert.equal(effApi.getItems()[0].id, '11111111-1111-4111-8111-111111111111');
    assert.ok(r1.row.querySelector('.ag-eff-compare-dot'), 'Row 1 must now show compare dot');
    assert.equal(r2.row.querySelector('.ag-eff-compare-dot'), null, 'Row 2 dot must be removed after sync');
    assert.equal(effIframeMsgs.length, effMsgsBeforeSync, 'Must not echo sync back to originating iframe');
    assert.equal(monitorIframeMsgs.length, monMsgsBeforeSync + 1, 'Must fan out sync to sibling monitor iframe');

    // Open request from monitor iframe re-focuses Usage Efficiency tab and broadcasts open command
    monitorTab.setAttribute('aria-selected', 'true');
    effSidebarTab.setAttribute('aria-selected', 'false');
    windowObj.dispatchEvent({
      type: 'message',
      source: monitorIframeWin,
      data: {
        type: 'ag-usage:efficiency-compare-open-request',
        activeId: '22222222-2222-4222-8222-222222222222',
        items: [
          { id: '11111111-1111-4111-8111-111111111111', title: 'Alpha Conversation', enabled: true, color: '#3b82f6' },
          { id: '22222222-2222-4222-8222-222222222222', title: 'Beta Conversation', enabled: true, color: '#10b981' },
        ],
      },
    });
    assert.equal(effSidebarTabClicks, 2, 'open-request must re-focus Usage Efficiency tab');
    assert.equal(effApi.getItems().length, 2);
    assert.equal(effIframeMsgs.at(-1).payload.action, 'open');
    assert.equal(effIframeMsgs.at(-1).payload.items.length, 2);

    // Clicking Usage efficiency a second time when already added (✓) must toggle/remove the conversation
    const effMsgsBeforeRemove = effIframeMsgs.length;
    windowObj.dispatchEvent({
      type: 'pointerdown',
      button: 0,
      target: r2.trigger,
    });
    const menuPopup2 = document.createElement('div');
    menuPopup2.setAttribute('data-testid', 'context-menu-popup');
    menuPopup2.setAttribute('role', 'menu');
    const renameItem2 = document.createElement('div');
    renameItem2.setAttribute('role', 'menuitem');
    renameItem2.textContent = 'Rename';
    menuPopup2.appendChild(renameItem2);
    body.appendChild(menuPopup2);
    for (const obs of mutObservers) obs.emitAdded(menuPopup2);

    const injectedRemoveBtn = menuPopup2.querySelector('.ag-eff-menu-item');
    assert.ok(injectedRemoveBtn, 'Second context menu must inject Usage efficiency item');
    assert.equal(injectedRemoveBtn.getAttribute('data-eff-added'), '1', 'Must show added state (✓)');
    assert.equal(injectedRemoveBtn.getAttribute('aria-checked'), 'true');
    injectedRemoveBtn.click();
    menuPopup2.remove();

    assert.equal(effApi.getItems().length, 1, 'Clicking Usage efficiency ✓ again must remove row 2');
    assert.equal(effApi.getItems()[0].id, '11111111-1111-4111-8111-111111111111');
    assert.equal(r2.row.querySelector('.ag-eff-compare-dot'), null, 'Row 2 dot must disappear after toggle removal');
    assert.equal(effIframeMsgs.length, effMsgsBeforeRemove + 1, 'Removal must broadcast sync to efficiency iframe');
    assert.equal(effIframeMsgs.at(-1).payload.action, 'sync');
    assert.equal(effIframeMsgs.at(-1).payload.items.length, 1);

    // When Usage Efficiency tab is NOT open yet and context menu [role="menu"] is still in DOM,
    // clicking Usage efficiency must NOT self-click .ag-eff-menu-item and must delegate to overlay open
    effSidebarTab.remove();
    const overlayCallsBefore = overlayCalls.length;
    windowObj.dispatchEvent({
      type: 'pointerdown',
      button: 0,
      target: r2.trigger,
    });
    const menuPopup3 = document.createElement('div');
    menuPopup3.setAttribute('data-testid', 'context-menu-popup');
    menuPopup3.setAttribute('role', 'menu');
    const renameItem3 = document.createElement('div');
    renameItem3.setAttribute('role', 'menuitem');
    renameItem3.textContent = 'Rename';
    menuPopup3.appendChild(renameItem3);
    body.appendChild(menuPopup3);
    for (const obs of mutObservers) obs.emitAdded(menuPopup3);

    const injectedAddBtn3 = menuPopup3.querySelector('.ag-eff-menu-item');
    assert.ok(injectedAddBtn3);
    let selfClicks = 0;
    injectedAddBtn3.addEventListener('click', () => {
      selfClicks += 1;
    });
    injectedAddBtn3.click();
    assert.equal(selfClicks, 1, 'Must never re-entrantly self-click .ag-eff-menu-item');
    assert.equal(overlayCalls.length, overlayCallsBefore + 1, 'Must delegate opening Usage Efficiency sidebar tab to overlay');
    assert.equal(overlayCalls.at(-1).fn, 'open');
    menuPopup3.remove();
  } finally {
    effApi.destroy();
    ptApi.destroy();
  }
});

test('efficiency-compare-bridge: auto-closes Usage Efficiency tab when empty & supports Project efficiency menus/dots', () => {
  const { document, body } = createMockDom({
    onCreateElement(node) {
      node.dataset = {};
      node.click = () => {
        node.dispatchEvent({
          type: 'click',
          button: 0,
          target: node,
          preventDefault() {},
          stopPropagation() {},
          stopImmediatePropagation() {},
        });
      };
      node.cloneNode = () => node;
    },
  });

  // Right-sidebar aux pane with Usage Monitor (must NEVER be closed) & Usage Efficiency
  const auxPane = document.createElement('div');
  auxPane.setAttribute('data-testid', 'aux-pane-split');
  const tablist = document.createElement('div');
  tablist.setAttribute('role', 'tablist');

  const monitorTab = document.createElement('button');
  monitorTab.setAttribute('role', 'tab');
  monitorTab.setAttribute('aria-selected', 'true');
  monitorTab.textContent = 'Usage Monitor';
  const monitorCloseBtn = document.createElement('button');
  monitorCloseBtn.setAttribute('aria-label', 'Close Usage Monitor');
  let monitorCloseClicks = 0;
  monitorCloseBtn.addEventListener('click', () => {
    monitorCloseClicks += 1;
  });

  const effTab = document.createElement('button');
  effTab.setAttribute('role', 'tab');
  effTab.setAttribute('aria-selected', 'false');
  effTab.textContent = 'Usage Efficiency';
  let effTabClicks = 0;
  effTab.addEventListener('click', () => {
    effTabClicks += 1;
    effTab.setAttribute('aria-selected', 'true');
  });
  const effCloseBtn = document.createElement('button');
  effCloseBtn.setAttribute('aria-label', 'Close Usage Efficiency');
  let effCloseClicks = 0;
  effCloseBtn.addEventListener('click', () => {
    effCloseClicks += 1;
    if (effTab.parentNode) effTab.remove();
    if (effCloseBtn.parentNode) effCloseBtn.remove();
  });

  tablist.appendChild(monitorTab);
  tablist.appendChild(monitorCloseBtn);
  tablist.appendChild(effTab);
  tablist.appendChild(effCloseBtn);
  auxPane.appendChild(tablist);

  const effIframeMsgs = [];
  const effIframeWin = {
    postMessage(payload, targetOrigin) {
      effIframeMsgs.push({ payload, targetOrigin });
    },
  };
  const effIframe = document.createElement('iframe');
  effIframe.setAttribute('data-testid', 'sidecar-iframe');
  effIframe.setAttribute('src', 'plugin://usage-monitor/efficiency');
  effIframe.contentWindow = effIframeWin;
  auxPane.appendChild(effIframe);
  body.appendChild(auxPane);

  // Left sidebar with a project header + conversation row under it
  const sidebarSplit = document.createElement('div');
  sidebarSplit.setAttribute('data-testid', 'sidebar-split');
  const projectGroup = document.createElement('div');
  const projectHeader = document.createElement('div');
  projectHeader.setAttribute('data-testid', 'project-header');
  const projectTitle = document.createElement('span');
  projectTitle.textContent = 'Usage Monitor';
  const projectTrigger = document.createElement('button');
  projectTrigger.setAttribute('aria-haspopup', 'menu');
  projectHeader.appendChild(projectTitle);
  projectHeader.appendChild(projectTrigger);

  const convRow = document.createElement('div');
  convRow.setAttribute('data-testid', 'conversation-row-sidebar');
  convRow.setAttribute('href', '/c/33333333-3333-4333-8333-333333333333');
  const convLabel = document.createElement('span');
  convLabel.className = 'truncate';
  convLabel.textContent = 'Project Work Chat';
  const convTrigger = document.createElement('button');
  convTrigger.setAttribute('aria-haspopup', 'menu');
  convRow.appendChild(convLabel);
  convRow.appendChild(convTrigger);

  projectGroup.appendChild(projectHeader);
  projectGroup.appendChild(convRow);
  sidebarSplit.appendChild(projectGroup);
  body.appendChild(sidebarSplit);

  const localStorage = createStorageMock();
  const winListeners = new Map();
  const mutObservers = [];
  const overlayCalls = [];
  const locationObj = {
    host: '127.0.0.1:45929',
    pathname: '/c/33333333-3333-4333-8333-333333333333',
    search: '',
    href: 'https://127.0.0.1:45929/c/33333333-3333-4333-8333-333333333333',
  };

  class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }
  class TrackedObserver {
    constructor(cb) {
      this.cb = cb;
      mutObservers.push(this);
    }
    observe() {}
    disconnect() {}
    emitAdded(node) {
      this.cb([{ addedNodes: [node] }]);
    }
  }

  let overlayCloseReturns = false; // first exercise direct DOM fallback, then overlay delegation
  const windowObj = {
    document,
    location: locationObj,
    localStorage,
    __AGUsageMonitorOverlay: {
      openEfficiencyComparison(payload) {
        overlayCalls.push({ fn: 'open', payload });
        if (!effTab.parentNode) tablist.appendChild(effTab);
        if (!effCloseBtn.parentNode) tablist.appendChild(effCloseBtn);
        return true;
      },
      closeEfficiencyComparison(payload) {
        overlayCalls.push({ fn: 'close', payload });
        if (overlayCloseReturns) {
          if (effTab.parentNode) effTab.remove();
          if (effCloseBtn.parentNode) effCloseBtn.remove();
        }
        return overlayCloseReturns;
      },
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = winListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchEvent(ev) {
      for (const fn of [...(winListeners.get(ev.type) || [])]) fn(ev);
    },
  };

  const sandbox = {
    globalThis: null,
    window: windowObj,
    document,
    location: locationObj,
    localStorage,
    URLSearchParams,
    CustomEvent: MockCustomEvent,
    MutationObserver: TrackedObserver,
    setTimeout: (fn, delay = 0) => {
      if (delay <= 80) {
        fn();
        return 0;
      }
      return 1;
    },
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
  };
  sandbox.globalThis = sandbox;
  windowObj.globalThis = sandbox;

  vm.runInNewContext(fs.readFileSync(EFF_BRIDGE_PATH, 'utf8'), sandbox, {
    filename: 'efficiency-compare-bridge.js',
  });
  const effApi = sandbox.__agPrismEfficiencyCompare;

  const openMenu = (targetEl, items = ['Rename', 'Archive']) => {
    windowObj.dispatchEvent({ type: 'pointerdown', button: 0, target: targetEl });
    const popup = document.createElement('div');
    popup.setAttribute('data-testid', 'context-menu-popup');
    popup.setAttribute('role', 'menu');
    for (const txt of items) {
      const it = document.createElement('div');
      it.setAttribute('role', 'menuitem');
      it.textContent = txt;
      popup.appendChild(it);
    }
    body.appendChild(popup);
    for (const obs of mutObservers) obs.emitAdded(popup);
    return popup;
  };

  try {
    effApi.sync();

    // 1. Manually opening empty Usage Efficiency tab (MSG_READY with items: []) must NOT auto-close it
    windowObj.dispatchEvent({
      type: 'message',
      source: effIframeWin,
      data: { type: 'ag-usage-monitor:efficiency-ready', view: 'efficiency', items: [] },
    });
    assert.equal(effCloseClicks, 0, 'Empty MSG_READY must never auto-close tab');
    assert.equal(overlayCalls.filter((c) => c.fn === 'close').length, 0);

    // 2. Conversation menu injects BOTH Usage efficiency AND Project efficiency
    const menu1 = openMenu(convTrigger);
    const convBtn = menu1.querySelector('.ag-eff-menu-item[data-eff-kind="conversation"]');
    const projBtn = menu1.querySelector('.ag-eff-menu-item[data-eff-kind="project"]');
    assert.ok(convBtn, 'Conversation context menu must include Usage efficiency');
    assert.ok(projBtn, 'Conversation context menu must include Project efficiency when workspace is known');
    assert.equal(projBtn.getAttribute('data-ag-eff-project'), 'usage monitor');

    // Add conversation -> opens tab
    convBtn.click();
    menu1.remove();
    assert.equal(effApi.getItems().length, 1);
    assert.equal(effTabClicks, 1);
    assert.equal(effCloseClicks, 0);

    // Toggle off the ONLY conversation -> removes it and auto-closes Usage Efficiency (never Usage Monitor)
    const menu2 = openMenu(convTrigger);
    const convBtn2 = menu2.querySelector('.ag-eff-menu-item[data-eff-kind="conversation"]');
    assert.equal(convBtn2.getAttribute('data-eff-added'), '1');
    convBtn2.click();
    menu2.remove();
    assert.equal(effApi.getItems().length, 0);
    assert.equal(effApi.getTabState().open, false);
    assert.equal(effCloseClicks, 1, 'Removing last conversation must auto-close Usage Efficiency tab');
    assert.equal(monitorCloseClicks, 0, 'Must never click Close Usage Monitor');

    // 3. Click Project efficiency from conversation menu -> adds project & shows dot on project-header
    const menu3 = openMenu(convTrigger);
    const projBtn3 = menu3.querySelector('.ag-eff-menu-item[data-eff-kind="project"]');
    projBtn3.click();
    menu3.remove();
    assert.equal(effApi.getItems().length, 1);
    assert.equal(effApi.getItems()[0].kind, 'project');
    assert.equal(effApi.getItems()[0].id, 'project:usage monitor');
    assert.ok(projectHeader.querySelector('.ag-eff-compare-dot'), 'Project header must show compare dot');

    // 4. Sidecar MSG_SYNC emptying the last item (chip × / Clear all) auto-closes tab via overlay
    overlayCloseReturns = true;
    const closeCallsBeforeSync = overlayCalls.filter((c) => c.fn === 'close').length;
    windowObj.dispatchEvent({
      type: 'message',
      source: effIframeWin,
      data: {
        type: 'ag-usage:efficiency-compare-sync',
        view: 'efficiency',
        items: [],
        autoClose: true,
      },
    });
    assert.equal(effApi.getItems().length, 0);
    assert.equal(projectHeader.querySelector('.ag-eff-compare-dot'), null, 'Project header dot removed after empty sync');
    assert.equal(
      overlayCalls.filter((c) => c.fn === 'close').length,
      closeCallsBeforeSync + 1,
      'Empty MSG_SYNC transition (>0 -> 0) must auto-close Usage Efficiency tab'
    );

    // 5. Project header context menu injects Project efficiency and toggles add/remove + auto-close
    const pMenu1 = openMenu(projectTrigger, ['Pin Entire Project', 'Close Project']);
    const pMenuBtn1 = pMenu1.querySelector('.ag-eff-menu-item[data-eff-kind="project"]');
    assert.ok(pMenuBtn1, 'Project header context menu must inject Project efficiency');
    assert.equal(pMenuBtn1.getAttribute('data-eff-added'), null);
    pMenuBtn1.click();
    pMenu1.remove();
    assert.equal(effApi.getItems().length, 1);
    assert.equal(effApi.getItems()[0].kind, 'project');
    assert.ok(projectHeader.querySelector('.ag-eff-compare-dot'));

    const closeCallsBeforeProjRemove = overlayCalls.filter((c) => c.fn === 'close').length;
    const pMenu2 = openMenu(projectTrigger, ['Pin Entire Project', 'Close Project']);
    const pMenuBtn2 = pMenu2.querySelector('.ag-eff-menu-item[data-eff-kind="project"]');
    assert.equal(pMenuBtn2.getAttribute('data-eff-added'), '1');
    pMenuBtn2.click();
    pMenu2.remove();
    assert.equal(effApi.getItems().length, 0);
    assert.equal(projectHeader.querySelector('.ag-eff-compare-dot'), null);
    assert.equal(
      overlayCalls.filter((c) => c.fn === 'close').length,
      closeCallsBeforeProjRemove + 1,
      'Removing last project via project-header menu must auto-close tab'
    );
    assert.equal(monitorCloseClicks, 0);
  } finally {
    effApi.destroy();
  }
});

test('v2.39.0 sidebar alignment: pinned-tabs & efficiency-compare-bridge handle Group By Status, Pinned, Cloud projects, Fork/Move to Project menus, and drag-safe star buttons', () => {
  const CID_STATUS = 'aaaa1111-1111-4111-8111-111111111111';
  const CID_CLOUD = 'bbbb2222-2222-4222-8222-222222222222';
  const env = mountPinnedTabsSandbox({ pathname: `/c/${CID_STATUS}` });
  const { document, sbPane: sidebarSplit, api } = env;
  const body = document.body;

  const mockReduxStore = {
    getState() {
      return {
        trajectorySummaries: {
          summaries: {
            [CID_STATUS]: {
              summary: {
                title: 'Status Grouped Session',
                workspaces: [{ workspaceFolderAbsoluteUri: 'file:///home/dev/Usage%20Monitor' }],
              },
            },
            [CID_CLOUD]: {
              summary: {
                title: 'Cloud Session',
                workspaces: [{ displayName: 'OPS345 Final Prep' }],
              },
            },
          },
        },
      };
    },
  };
  const sbRoot = document.querySelector('[data-testid="sidebar-split"]') || sidebarSplit;
  sbRoot.__reactFiber$test = { memoizedProps: { store: mockReduxStore }, return: null };

  // Build v2.39.0 sidebar structure: Group By: Status + Cloud project header container + custom window controls
  const statusGroup = document.createElement('div');
  statusGroup.setAttribute('data-testid', 'session-status-group');
  const statusToggle = document.createElement('button');
  statusToggle.setAttribute('data-testid', 'session-status-group-toggle');
  statusToggle.textContent = 'Running';
  const statusList = document.createElement('div');
  statusList.setAttribute('data-testid', 'session-status-group-list');
  const statusRow = document.createElement('div');
  statusRow.setAttribute('data-testid', 'conversation-row-sidebar');
  statusRow.setAttribute('data-cascade-id', CID_STATUS);
  const statusTitle = document.createElement('span');
  statusTitle.className = 'truncate';
  statusTitle.textContent = 'Status Grouped Session';
  statusRow.appendChild(statusTitle);
  statusList.appendChild(statusRow);
  statusGroup.appendChild(statusToggle);
  statusGroup.appendChild(statusList);

  const projContainer = document.createElement('div');
  projContainer.setAttribute('data-testid', 'project-header-container');
  const cloudHeader = document.createElement('button');
  cloudHeader.setAttribute('data-testid', 'project-header');
  cloudHeader.setAttribute('data-project-card', 'true');
  cloudHeader.setAttribute('data-project-label', 'OPS345 Final Prep');
  cloudHeader.setAttribute('data-project-icon', 'cloud');
  cloudHeader.setAttribute('data-location-id', 'cloud-ops345');
  const iconSpan = document.createElement('span');
  iconSpan.setAttribute('data-testid', 'project-header-icon');
  iconSpan.textContent = 'cloud';
  const badgeSpan = document.createElement('span');
  badgeSpan.setAttribute('data-testid', 'project-header-badge');
  badgeSpan.textContent = '3';
  const lblSpan = document.createElement('span');
  lblSpan.className = 'truncate';
  lblSpan.textContent = 'OPS345 Final Prep';
  cloudHeader.appendChild(iconSpan);
  cloudHeader.appendChild(lblSpan);
  cloudHeader.appendChild(badgeSpan);
  const cloudActions = document.createElement('div');
  cloudActions.setAttribute('data-testid', 'project-header-actions');
  const cloudMenuTrigger = document.createElement('button');
  cloudMenuTrigger.setAttribute('aria-haspopup', 'menu');
  cloudMenuTrigger.textContent = '...';
  cloudActions.appendChild(cloudMenuTrigger);
  projContainer.appendChild(cloudHeader);
  projContainer.appendChild(cloudActions);

  const cloudRow = document.createElement('div');
  cloudRow.setAttribute('data-testid', 'conversation-row-sidebar');
  cloudRow.setAttribute('data-cascade-id', CID_CLOUD);
  const cloudTitle = document.createElement('span');
  cloudTitle.className = 'truncate';
  cloudTitle.textContent = 'Cloud Session';
  cloudRow.appendChild(cloudTitle);

  const cloudSection = document.createElement('div');
  cloudSection.appendChild(projContainer);
  cloudSection.appendChild(cloudRow);

  sidebarSplit.appendChild(statusGroup);
  sidebarSplit.appendChild(cloudSection);

  // Add top-right custom window controls overlapping hostCol right edge
  const customWinControls = document.createElement('div');
  customWinControls.setAttribute('data-testid', 'custom-window-controls');
  customWinControls.setRect({ left: 880, right: 1000, top: 0, bottom: 36, width: 120, height: 36 });
  body.appendChild(customWinControls);

  try {
    api.sync({ pinnedTabs: 'on' });

    const starBtn = statusRow.querySelector('.ag-pt-star-btn');
    assert.ok(starBtn, 'Star button injected on status-grouped row');
    assert.equal(starBtn.getAttribute('draggable'), 'false', 'Star button must disable drag to avoid interfering with drag-to-mention/project');

    let dragPrevented = false;
    let dragStopped = false;
    starBtn.dispatchEvent({
      type: 'dragstart',
      preventDefault() { dragPrevented = true; },
      stopPropagation() { dragStopped = true; },
    });
    assert.equal(dragPrevented, true, 'Star button dragstart must preventDefault');
    assert.equal(dragStopped, true, 'Star button dragstart must stopPropagation');

    // Pin status-grouped row -> falls back to Redux trajectorySummaries project name
    starBtn.click();
    api.refresh();
    const tabs = api.getTabs();
    assert.equal(tabs.length, 1);
    assert.equal(tabs[0].id, CID_STATUS);
    assert.equal(tabs[0].project, 'Usage Monitor', 'Group By: Status row must resolve project via Redux summary fallback');

    // Pin cloud project row -> reads clean data-project-label without icon/badge text
    const cloudStar = cloudRow.querySelector('.ag-pt-star-btn');
    assert.ok(cloudStar);
    cloudStar.click();
    api.refresh();
    const tabs2 = api.getTabs();
    assert.equal(tabs2[1].project, 'OPS345 Final Prep', 'Cloud project header must extract data-project-label cleanly');

    // Top-right window controls inset applied cleanly
    const bar = document.getElementById('ag-prism-pinned-tabs');
    assert.equal(bar.style.getPropertyValue('--ag-pt-right-inset'), '120px', 'Pinned tab bar reserves inset for top-right custom-window-controls');
  } finally {
    api.destroy();
  }

  // Also test efficiency-compare-bridge against the same v2.39.0 DOM + Redux store
  const storage = createStorageMock();
  const winListeners = new Map();
  const windowObj = {
    location: { pathname: `/c/${CID_STATUS}`, host: '127.0.0.1:45929' },
    localStorage: storage,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      for (const fn of winListeners.get(ev.type) || []) fn(ev);
    },
    __AGUsageMonitorOverlay: {
      openEfficiencyComparison() { return true; },
      syncEfficiencyCompareItems() {},
      closeEfficiencyComparison() { return true; },
    },
  };
  const mutObservers = [];
  const effSandbox = {
    window: windowObj,
    document,
    localStorage: storage,
    setTimeout,
    clearTimeout,
    KeyboardEvent: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    MutationObserver: class {
      constructor(cb) { this._cb = cb; mutObservers.push(this); }
      observe() {}
      disconnect() {}
      emitAdded(node) { this._cb([{ type: 'childList', target: body, addedNodes: [node], removedNodes: [] }]); }
    },
    console,
  };
  effSandbox.globalThis = effSandbox;
  vm.runInNewContext(fs.readFileSync(EFF_BRIDGE_PATH, 'utf8'), effSandbox, {
    filename: 'efficiency-compare-bridge.js',
  });
  const effApi = effSandbox.__agPrismEfficiencyCompare;
  effApi.sync();

  try {
    // 1. Conversation menu with v2.39 "Fork" & "Move to Project" on a Group By: Status row
    windowObj.dispatchEvent({ type: 'contextmenu', target: statusRow });
    const convMenu = document.createElement('div');
    convMenu.setAttribute('data-testid', 'context-menu-popup');
    convMenu.setAttribute('role', 'menu');
    for (const label of ['Fork', 'Move to Project']) {
      const mi = document.createElement('div');
      mi.setAttribute('role', 'menuitem');
      mi.textContent = label;
      convMenu.appendChild(mi);
    }
    body.appendChild(convMenu);
    for (const obs of mutObservers) obs.emitAdded(convMenu);
    const effConvItem = convMenu.querySelector('.ag-eff-menu-item[data-eff-kind="conversation"]');
    const effProjItem = convMenu.querySelector('.ag-eff-menu-item[data-eff-kind="project"]');
    assert.ok(effConvItem, 'v2.39 Fork/Move to Project conversation menu must receive Usage efficiency');
    assert.ok(effProjItem, 'Group By: Status row must still receive Project efficiency via Redux summary fallback');
    assert.equal(effProjItem.getAttribute('data-ag-eff-project'), 'usage monitor');
    convMenu.remove();

    // 2. Cloud project header container action trigger resolves exact data-project-label
    windowObj.dispatchEvent({ type: 'pointerdown', button: 0, target: cloudMenuTrigger });
    const projMenu = document.createElement('div');
    projMenu.setAttribute('data-testid', 'context-menu-popup');
    projMenu.setAttribute('role', 'menu');
    const pm = document.createElement('div');
    pm.setAttribute('role', 'menuitem');
    pm.textContent = 'New Conversation';
    projMenu.appendChild(pm);
    body.appendChild(projMenu);
    for (const obs of mutObservers) obs.emitAdded(projMenu);
    const cloudProjItem = projMenu.querySelector('.ag-eff-menu-item[data-eff-kind="project"]');
    assert.ok(cloudProjItem, 'Cloud project-header-container action menu must receive Project efficiency');
    assert.equal(cloudProjItem.getAttribute('data-ag-eff-project'), 'ops345 final prep');
    projMenu.remove();
  } finally {
    effApi.destroy();
  }
});

test('pinned-tabs keeps --ag-pt-left-inset intact across decoy left-0 top-0 sentinels, transient zero-rect frames, and starred tab switches', () => {
  const { body, document } = createMockDom({
    onCreateElement(node) {
      node.dataset = {};
      node.click = () => {
        node.dispatchEvent({
          type: 'click',
          button: 0,
          target: node,
          preventDefault() {},
          stopPropagation() {},
          stopImmediatePropagation() {},
        });
      };
      node.cloneNode = () => node;
    },
  });

  const hostCol = document.createElement('div');
  hostCol.className = 'flex-1 flex flex-col min-w-0 min-h-0 browser-hole-opaque';
  hostCol.setRect({ left: 1, right: 1000, top: 0, bottom: 800, width: 999, height: 800 });

  const tbWrap = document.createElement('div');
  tbWrap.className = 'shrink-0';
  tbWrap.setAttribute('data-main-content-header', 'true');
  const titlebar = document.createElement('div');
  titlebar.className = 'flex w-full min-w-0 select-none items-center justify-between overflow-hidden @container/titlebar';
  titlebar.setRect({ left: 1, right: 1000, top: 0, bottom: 40, width: 999, height: 40 });
  tbWrap.appendChild(titlebar);

  const convView = document.createElement('div');
  convView.setAttribute('data-testid', 'conversation-view');
  convView.setAttribute('data-cascade-id', '11111111-1111-4111-8111-111111111111');
  hostCol.appendChild(tbWrap);
  hostCol.appendChild(convView);
  body.appendChild(hostCol);

  // Decoy hidden h-0 w-0 sentinel matching `div.absolute.left-0.top-0` BEFORE the real controls cluster
  const decoySentinel = document.createElement('div');
  decoySentinel.setAttribute('aria-hidden', 'true');
  decoySentinel.className = 'pointer-events-none absolute left-0 top-0 h-0 w-0 overflow-hidden';
  decoySentinel.setRect({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });
  body.appendChild(decoySentinel);

  // Real top-left controls cluster (initially without sidebar-toggle to exercise fallback, then with it)
  const overlayCluster = document.createElement('div');
  overlayCluster.className = 'absolute left-0 top-0 flex items-center shrink-0 z-50';
  overlayCluster.setRect({ left: 0, right: 200, top: 0, bottom: 40, width: 200, height: 40 });
  body.appendChild(overlayCluster);

  const resizeObservers = [];
  class MockResizeObserver {
    constructor(cb) {
      this._cb = cb;
      this.observed = new Set();
      resizeObservers.push(this);
    }
    observe(el) { this.observed.add(el); }
    unobserve(el) { this.observed.delete(el); }
    disconnect() { this.observed.clear(); }
    trigger() { this._cb([]); }
  }

  const locationObj = {
    host: '127.0.0.1:45929',
    pathname: '/c/11111111-1111-4111-8111-111111111111',
    search: '',
    href: 'https://127.0.0.1:45929/c/11111111-1111-4111-8111-111111111111',
  };
  const localStorage = createStorageMock();
  const windowObj = {
    document,
    location: locationObj,
    localStorage,
    history: {
      pushState(_s, _t, url) {
        const u = new URL(url, 'https://127.0.0.1:45929');
        locationObj.pathname = u.pathname;
        locationObj.href = u.href;
        const m = u.pathname.match(/\/c\/([0-9a-f-]{36})/i);
        if (m) convView.setAttribute('data-cascade-id', m[1]);
      },
    },
    addEventListener() {},
    removeEventListener() {},
  };
  const sandbox = {
    globalThis: null,
    window: windowObj,
    document,
    location: locationObj,
    localStorage,
    URLSearchParams,
    ResizeObserver: MockResizeObserver,
    PopStateEvent: class PopStateEvent { constructor(type) { this.type = type; } },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  sandbox.globalThis = sandbox;
  windowObj.globalThis = sandbox;
  vm.runInNewContext(fs.readFileSync(PINNED_TABS_PATH, 'utf8'), sandbox, { filename: 'pinned-tabs.js' });
  const api = sandbox.__agPrismPinnedTabs;

  try {
    api.sync({ pinnedTabs: 'on' });
    api.pinTab({ id: '11111111-1111-4111-8111-111111111111', title: 'Starred One', project: 'OPS345' });
    api.pinTab({ id: '22222222-2222-4222-8222-222222222222', title: 'Starred Two', project: 'OPS345' });
    api.refresh();

    const bar = document.getElementById('ag-prism-pinned-tabs');
    assert.equal(
      bar.style.getPropertyValue('--ag-pt-left-inset'),
      '199px',
      'Fallback must skip h-0 w-0 aria-hidden sentinel and use the real top-left controls cluster'
    );

    // Attach sidebar-toggle inside overlayCluster, simulate a transient 0x0 overlay rect during route switch,
    // then recover via ResizeObserver (verifies ResizeObserver is attached even when transient rect was 0x0)
    const sbToggle = document.createElement('button');
    sbToggle.setAttribute('data-testid', 'sidebar-toggle');
    overlayCluster.appendChild(sbToggle);
    overlayCluster.setRect({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });
    api.refresh();
    assert.ok(
      resizeObservers.some((ro) => ro.observed.has(hostCol) && ro.observed.has(overlayCluster)),
      'ResizeObserver must still observe hostCol and overlayCluster after a transient 0x0 rect'
    );

    // Restore overlayCluster rect and fire ResizeObserver
    overlayCluster.setRect({ left: 0, right: 200, top: 0, bottom: 40, width: 200, height: 40 });
    for (const ro of resizeObservers) ro.trigger();
    assert.equal(bar.style.getPropertyValue('--ag-pt-left-inset'), '199px');

    // Switch between starred tabs -> --ag-pt-left-inset remains 199px (never collapses behind controls)
    bar.querySelectorAll('.ag-pt-tab')[1].click();
    api.refresh();
    assert.equal(locationObj.pathname, '/c/22222222-2222-4222-8222-222222222222');
    assert.equal(bar.style.getPropertyValue('--ag-pt-left-inset'), '199px');

    // Transient 0x0 hostCol frame during layout swap must not wipe existing --ag-pt-left-inset
    hostCol.setRect({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });
    for (const ro of resizeObservers) ro.trigger();
    assert.equal(bar.style.getPropertyValue('--ag-pt-left-inset'), '199px');
  } finally {
    api.destroy();
  }
});

test('pinned-tabs sets --ag-pt-right-inset for toggle-aux-sidebar overlay, takes Math.max with custom-window-controls, and clears when expanded', () => {
  const { body, document } = createMockDom({
    onCreateElement(node) {
      node.dataset = {};
      node.click = () => {
        const ev = {
          type: 'click',
          button: 0,
          target: node,
          preventDefault() {},
          stopPropagation() {},
          stopImmediatePropagation() {},
        };
        document.dispatchEvent(ev);
        node.dispatchEvent(ev);
      };
      node.cloneNode = () => node;
    },
  });

  const hostCol = document.createElement('div');
  hostCol.className = 'flex-1 flex flex-col min-w-0 min-h-0 browser-hole-opaque';
  hostCol.setRect({ left: 257, right: 1000, top: 0, bottom: 800, width: 743, height: 800 });

  const tbWrap = document.createElement('div');
  tbWrap.className = 'shrink-0';
  tbWrap.setAttribute('data-main-content-header', 'true');
  const titlebar = document.createElement('div');
  titlebar.className = 'flex w-full min-w-0 select-none items-center justify-between overflow-hidden @container/titlebar';
  titlebar.setRect({ left: 257, right: 1000, top: 0, bottom: 40, width: 743, height: 40 });
  tbWrap.appendChild(titlebar);

  const convView = document.createElement('div');
  convView.setAttribute('data-testid', 'conversation-view');
  convView.setAttribute('data-cascade-id', '11111111-1111-4111-8111-111111111111');
  hostCol.appendChild(tbWrap);
  hostCol.appendChild(convView);
  body.appendChild(hostCol);

  // Floating top-right toggle-aux-sidebar overlay (matches live Antigravity 2.0: div.absolute.right-0.z-50 without top-0)
  const rightOverlay = document.createElement('div');
  rightOverlay.className = 'absolute right-0 z-50 flex items-center shrink-0';
  rightOverlay.setRect({ left: 964, right: 1000, top: 0, bottom: 40, width: 36, height: 40 });
  const auxToggle = document.createElement('button');
  auxToggle.setAttribute('data-testid', 'toggle-aux-sidebar');
  auxToggle.setAttribute('aria-label', 'Toggle Side Panel');
  auxToggle.setRect({ left: 964, right: 992, top: 6, bottom: 34, width: 28, height: 28 });
  rightOverlay.appendChild(auxToggle);
  body.appendChild(rightOverlay);

  const resizeObservers = [];
  class MockResizeObserver {
    constructor(cb) {
      this._cb = cb;
      this.observed = new Set();
      resizeObservers.push(this);
    }
    observe(el) { this.observed.add(el); }
    unobserve(el) { this.observed.delete(el); }
    disconnect() { this.observed.clear(); }
    trigger() { this._cb([]); }
  }

  const locationObj = {
    host: '127.0.0.1:45929',
    pathname: '/c/11111111-1111-4111-8111-111111111111',
    search: '',
    href: 'https://127.0.0.1:45929/c/11111111-1111-4111-8111-111111111111',
  };
  const localStorage = createStorageMock();
  const windowObj = {
    document,
    location: locationObj,
    localStorage,
    history: { pushState() {} },
    addEventListener() {},
    removeEventListener() {},
  };
  const sandbox = {
    globalThis: null,
    window: windowObj,
    document,
    location: locationObj,
    localStorage,
    URLSearchParams,
    ResizeObserver: MockResizeObserver,
    PopStateEvent: class PopStateEvent { constructor(type) { this.type = type; } },
    setTimeout: (fn, delay = 0) => {
      if (delay <= 80) fn();
      return 1;
    },
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
  };
  sandbox.globalThis = sandbox;
  windowObj.globalThis = sandbox;
  vm.runInNewContext(fs.readFileSync(PINNED_TABS_PATH, 'utf8'), sandbox, { filename: 'pinned-tabs.js' });
  const api = sandbox.__agPrismPinnedTabs;

  try {
    api.sync({ pinnedTabs: 'on' });
    api.pinTab({ id: '22222222-2222-4222-8222-222222222222', title: 'Other Tab', project: 'Usage Monitor' });
    api.refresh();

    const bar = document.getElementById('ag-prism-pinned-tabs');
    assert.equal(bar.style.getPropertyValue('--ag-pt-right-inset'), '36px');
    assert.equal(api.getDebugState().rightInset, '36px');
    assert.ok(
      resizeObservers.some((ro) => ro.observed.has(rightOverlay)),
      'ResizeObserver must observe top-right toggle-aux-sidebar overlay'
    );

    // Expanding aux sidebar shrinks hostCol so it no longer overlaps rightOverlay -> clears inset
    hostCol.setRect({ left: 257, right: 650, top: 0, bottom: 800, width: 393, height: 800 });
    for (const ro of resizeObservers) ro.trigger();
    assert.equal(bar.style.getPropertyValue('--ag-pt-right-inset'), '');
    assert.equal(api.getDebugState().rightInset, '');

    // Collapsing aux sidebar back + adding wider custom-window-controls -> Math.max picks 120px
    hostCol.setRect({ left: 257, right: 1000, top: 0, bottom: 800, width: 743, height: 800 });
    const winControls = document.createElement('div');
    winControls.setAttribute('data-testid', 'custom-window-controls');
    winControls.setRect({ left: 880, right: 1000, top: 0, bottom: 32, width: 120, height: 32 });
    body.appendChild(winControls);
    auxToggle.click();
    assert.equal(bar.style.getPropertyValue('--ag-pt-right-inset'), '120px');

    // Removing custom-window-controls & clicking toggle-aux-sidebar restores 36px
    winControls.remove();
    auxToggle.click();
    assert.equal(bar.style.getPropertyValue('--ag-pt-right-inset'), '36px');
  } finally {
    api.destroy();
  }
});

test('pinned-tabs + new-tab button opens draft New Conversation tab on /, prevents false promotion on existing sidebar rows, promotes in-place on /, refreshes title, and closes cleanly', () => {
  const { body, document } = createMockDom({
    onCreateElement(node) {
      node.dataset = {};
      node.click = () => {
        const ev = {
          type: 'click',
          button: 0,
          target: node,
          preventDefault() {},
          stopPropagation() {},
          stopImmediatePropagation() {},
        };
        document.dispatchEvent(ev);
        node.dispatchEvent(ev);
      };
      node.cloneNode = () => node;
    },
  });

  const hostCol = document.createElement('div');
  hostCol.className = 'flex-1 flex flex-col min-w-0 min-h-0 browser-hole-opaque';
  hostCol.setRect({ left: 257, right: 1000, top: 0, bottom: 800, width: 743, height: 800 });

  const tbWrap = document.createElement('div');
  tbWrap.className = 'shrink-0';
  tbWrap.setAttribute('data-main-content-header', 'true');
  const titlebar = document.createElement('div');
  titlebar.className = 'flex w-full min-w-0 select-none items-center justify-between overflow-hidden @container/titlebar';
  titlebar.setRect({ left: 257, right: 1000, top: 0, bottom: 40, width: 743, height: 40 });
  const bcProj = document.createElement('span');
  bcProj.setAttribute('data-testid', 'breadcrumb-segment');
  bcProj.textContent = 'Usage Monitor';
  const bcTitle = document.createElement('span');
  bcTitle.setAttribute('data-testid', 'breadcrumb-segment');
  bcTitle.textContent = 'Pinned One';
  titlebar.appendChild(bcProj);
  titlebar.appendChild(bcTitle);
  tbWrap.appendChild(titlebar);

  const convView = document.createElement('div');
  convView.setAttribute('data-testid', 'conversation-view');
  convView.setAttribute('data-cascade-id', '11111111-1111-4111-8111-111111111111');
  const homeGreeting = document.createElement('div');
  homeGreeting.setAttribute('data-testid', 'home-greeting');
  homeGreeting.textContent = 'New Conversation';

  hostCol.appendChild(tbWrap);
  hostCol.appendChild(convView);
  body.appendChild(hostCol);

  const host = '127.0.0.1:45929';
  const locationObj = {
    host,
    pathname: '/c/11111111-1111-4111-8111-111111111111',
    search: '?useWebSocket=false',
    href: `https://${host}/c/11111111-1111-4111-8111-111111111111?useWebSocket=false`,
  };

  const sidebarSplit = document.createElement('div');
  sidebarSplit.setAttribute('data-testid', 'sidebar-split');
  const makeSidebarRow = (id, title) => {
    const row = document.createElement('div');
    row.setAttribute('data-testid', 'conversation-row-sidebar');
    row.setAttribute('href', `/c/${id}`);
    const lbl = document.createElement('span');
    lbl.className = 'truncate';
    lbl.textContent = title;
    row.appendChild(lbl);
    row.addEventListener('click', () => {
      locationObj.pathname = `/c/${id}`;
      locationObj.href = `https://${host}/c/${id}${locationObj.search}`;
      if (homeGreeting.parentNode) homeGreeting.remove();
      if (!convView.parentNode) hostCol.appendChild(convView);
      convView.setAttribute('data-cascade-id', id);
      bcTitle.textContent = title;
    });
    return row;
  };
  const row1 = makeSidebarRow('11111111-1111-4111-8111-111111111111', 'Pinned One');
  const row2 = makeSidebarRow('22222222-2222-4222-8222-222222222222', 'Existing Unstarred Two');
  sidebarSplit.appendChild(row1);
  sidebarSplit.appendChild(row2);
  body.appendChild(sidebarSplit);

  const routerNavCalls = [];
  const routerPreloadCalls = [];
  const mockRouter = {
    parseLocation() { return {}; },
    navigate(opts) {
      routerNavCalls.push(opts);
      const to = String(opts?.to || '/');
      locationObj.pathname = to;
      locationObj.href = `https://${host}${to}${locationObj.search}`;
      if (to === '/') {
        if (convView.parentNode) convView.remove();
        if (!homeGreeting.parentNode) hostCol.appendChild(homeGreeting);
      } else {
        const m = to.match(/\/c\/([0-9a-f-]{36})/i);
        if (homeGreeting.parentNode) homeGreeting.remove();
        if (!convView.parentNode) hostCol.appendChild(convView);
        if (m) convView.setAttribute('data-cascade-id', m[1]);
      }
    },
    preloadRoute(opts) {
      routerPreloadCalls.push(opts);
      return Promise.resolve();
    },
  };
  convView.__reactFiber$test = {
    return: null,
    dependencies: { firstContext: { memoizedValue: mockRouter, next: null } },
  };
  homeGreeting.__reactFiber$test = {
    return: null,
    dependencies: { firstContext: { memoizedValue: mockRouter, next: null } },
  };

  const localStorage = createStorageMock();
  const intervalCbs = [];
  const windowObj = {
    document,
    location: locationObj,
    localStorage,
    history: { pushState() {} },
    addEventListener() {},
    removeEventListener() {},
  };
  const sandbox = {
    globalThis: null,
    window: windowObj,
    document,
    location: locationObj,
    localStorage,
    URLSearchParams,
    PopStateEvent: class PopStateEvent { constructor(type) { this.type = type; } },
    setTimeout: (fn, delay = 0) => {
      if (delay <= 80) fn();
      return 1;
    },
    clearTimeout() {},
    setInterval: (fn) => {
      intervalCbs.push(fn);
      return intervalCbs.length;
    },
    clearInterval() {},
  };
  sandbox.globalThis = sandbox;
  windowObj.globalThis = sandbox;
  vm.runInNewContext(fs.readFileSync(PINNED_TABS_PATH, 'utf8'), sandbox, { filename: 'pinned-tabs.js' });
  const api = sandbox.__agPrismPinnedTabs;

  try {
    api.sync({ pinnedTabs: 'on' });
    api.pinTab({ id: '11111111-1111-4111-8111-111111111111', title: 'Pinned One', project: 'Usage Monitor' });
    api.refresh();

    const bar = document.getElementById('ag-prism-pinned-tabs');
    assert.ok(bar);
    // DOM order: .ag-pt-track-wrap, .ag-pt-new-tab, .ag-pt-actions
    assert.equal(bar.children[0].className, 'ag-pt-track-wrap');
    assert.equal(bar.children[1].className, 'ag-pt-new-tab');
    assert.equal(bar.children[2].className, 'ag-pt-actions');

    const newTabBtn = bar.children[1];
    newTabBtn.click();

    // Verify router navigated to '/', draft tab active & not persisted, Pin current hidden
    assert.equal(routerNavCalls.at(-1).to, '/');
    assert.equal(locationObj.pathname, '/');
    assert.equal(api.getDebugState().draftTabOpen, true);
    assert.equal(api.getTabs().length, 1, 'Draft tab must never be persisted to getTabs()');
    const rawStored = localStorage.getItem(api.getStorageKey()) || '';
    assert.equal(rawStored.includes('__ag_pt_new_conversation__'), false, 'Draft ID must never touch localStorage');

    let tabEls = bar.querySelectorAll('.ag-pt-tab');
    assert.equal(tabEls.length, 2);
    const draftEl = tabEls[1];
    assert.equal(draftEl.getAttribute('data-draft'), '1');
    assert.equal(draftEl.getAttribute('data-active'), '1');
    assert.equal(draftEl.getAttribute('draggable'), 'false');
    assert.equal(draftEl.querySelector('.ag-pt-label').textContent, 'New Conversation');
    assert.equal(bar.querySelector('.ag-pt-pin-current'), null, 'Pin current must stay hidden on draft tab');

    // Hovering draft tab must never call preloadRoute with draft ID
    draftEl.dispatchEvent({ type: 'pointerenter', target: draftEl });
    assert.equal(routerPreloadCalls.length, 0);

    // Clicking an existing unstarred sidebar row while on '/' must NOT falsely promote/pin it
    row2.click();
    api.refresh();
    assert.equal(locationObj.pathname, '/c/22222222-2222-4222-8222-222222222222');
    assert.equal(api.getTabs().length, 1, 'Existing conversation clicked from / must not be auto-pinned');
    assert.equal(api.getDebugState().draftTabOpen, true, 'Draft tab remains open until explicitly closed or promoted');
    assert.ok(bar.querySelector('.ag-pt-pin-current'), 'Option A Pin current should show for unstarred row2');

    // Click + again to focus '/', then simulate first message creating a brand-new UUID route with initial "Untitled Conversation"
    newTabBtn.click();
    assert.equal(locationObj.pathname, '/');
    const newId = '33333333-3333-4333-8333-333333333333';
    if (homeGreeting.parentNode) homeGreeting.remove();
    hostCol.appendChild(convView);
    convView.setAttribute('data-cascade-id', newId);
    locationObj.pathname = `/c/${newId}`;
    locationObj.href = `https://${host}/c/${newId}${locationObj.search}`;
    bcTitle.textContent = 'Untitled Conversation';
    api.refresh();

    assert.equal(api.getDebugState().draftTabOpen, false, 'Draft tab must clear after promotion');
    assert.deepEqual(
      Array.from(api.getTabs(), (t) => t.id),
      ['11111111-1111-4111-8111-111111111111', newId],
      'New conversation must promote in-place to persisted pinned tab'
    );
    tabEls = bar.querySelectorAll('.ag-pt-tab');
    assert.equal(tabEls.length, 2);
    assert.equal(tabEls[1].getAttribute('data-draft'), null);
    assert.equal(tabEls[1].getAttribute('data-active'), '1');
    assert.equal(tabEls[1].getAttribute('data-tab-id'), newId);

    // Subsequent async title update via status interval refreshes both DOM label and stored title
    bcTitle.textContent = 'Fresh Generated Title';
    for (const cb of intervalCbs) cb();
    assert.equal(tabEls[1].querySelector('.ag-pt-label').textContent, 'Fresh Generated Title');
    assert.equal(api.getTabs()[1].title, 'Fresh Generated Title');

    // Closing a draft tab via close button cleans it up without altering persisted tabs
    newTabBtn.click();
    assert.equal(api.getDebugState().draftTabOpen, true);
    bar.querySelector('.ag-pt-tab[data-draft="1"] .ag-pt-close').click();
    api.refresh();
    assert.equal(api.getDebugState().draftTabOpen, false);
    assert.equal(bar.querySelector('.ag-pt-tab[data-draft="1"]'), null);
    assert.equal(api.getTabs().length, 2);

    // Closing a draft tab via middle-click cleans it up without altering persisted tabs
    newTabBtn.click();
    assert.equal(api.getDebugState().draftTabOpen, true);
    bar.querySelector('.ag-pt-tab[data-draft="1"]').dispatchEvent({
      type: 'auxclick',
      button: 1,
      preventDefault() {},
      stopPropagation() {},
    });
    api.refresh();
    assert.equal(api.getDebugState().draftTabOpen, false);
    assert.equal(bar.querySelector('.ag-pt-tab[data-draft="1"]'), null);
    assert.equal(api.getTabs().length, 2);
  } finally {
    api.destroy();
  }
});

test('pinned-tabs dispatches instant ag-usage:route-change on switch and ag-usage:preload-conversation on hover', () => {
  const host = 'events-test:1234';
  const idA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const idB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const locationObj = { host, pathname: `/c/${idA}`, search: '', href: `https://${host}/c/${idA}` };
  const store = new Map();
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const { body, document } = createMockDom({
    onCreateElement(node) {
      node.dataset = {};
    },
  });
  const hostCol = document.createElement('div');
  const tbWrapper = document.createElement('div');
  const titlebar = document.createElement('div');
  titlebar.className = '@container/titlebar';
  tbWrapper.appendChild(titlebar);
  hostCol.appendChild(tbWrapper);
  const convView = document.createElement('div');
  convView.setAttribute('data-testid', 'conversation-view');
  convView.setAttribute('data-cascade-id', idA);
  hostCol.appendChild(convView);
  body.appendChild(hostCol);

  const emitted = [];
  const windowObj = {
    document,
    location: locationObj,
    localStorage,
    history: {
      pushState(_s, _t, url) {
        locationObj.pathname = String(url);
        locationObj.href = `https://${host}${url}`;
      },
    },
    CustomEvent: class CustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent(ev) {
      emitted.push(ev);
    },
  };
  const sandbox = {
    globalThis: null,
    window: windowObj,
    document,
    location: locationObj,
    localStorage,
    URLSearchParams,
    CustomEvent: windowObj.CustomEvent,
    PopStateEvent: class PopStateEvent { constructor(type) { this.type = type; } },
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
  };
  sandbox.globalThis = sandbox;
  windowObj.globalThis = sandbox;

  vm.runInNewContext(fs.readFileSync(PINNED_TABS_PATH, 'utf8'), sandbox, { filename: 'pinned-tabs.js' });
  const api = sandbox.__agPrismPinnedTabs;
  try {
    api.sync({ pinnedTabs: 'on' });
    api.pinTab({ id: idA, title: 'Tab A', project: 'Demo' });
    api.pinTab({ id: idB, title: 'Tab B', project: 'Demo' });
    api.refresh();

    const bar = document.getElementById('ag-prism-pinned-tabs');
    const tabB = bar.querySelector(`.ag-pt-tab[data-tab-id="${idB}"]`);
    assert.ok(tabB);

    tabB.dispatchEvent({ type: 'pointerenter' });
    assert.ok(
      emitted.some((e) => e.type === 'ag-usage:preload-conversation' && e.detail?.cascadeId === idB),
      'Hovering a pinned tab must emit ag-usage:preload-conversation'
    );

    tabB.dispatchEvent({ type: 'mousedown', button: 0, target: tabB });
    assert.ok(
      emitted.some((e) => e.type === 'ag-usage:route-change' && e.detail?.cascadeId === idB),
      'Switching to a pinned tab must immediately emit ag-usage:route-change'
    );
  } finally {
    api.destroy();
  }
});
